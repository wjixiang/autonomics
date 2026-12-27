//! Per-turn relevance ranking over the current harness's eligible skills.
//! Optional embedding scores augment the offline lexical and concept scores.

use std::collections::{BTreeMap, HashMap, HashSet};

use super::routing::Candidate;

const MAX_RESULTS: usize = 3;

// Each axis of the concept vector groups synonymous phrases and abbreviations.
// Cross-language matching is intentionally limited to this vocabulary. The
// lexical score also works on arbitrary English words and Chinese bigrams.
const CONCEPTS: &[&str] = &[
    "单细胞|single cell|scrna seq|scrnaseq",
    "质控|质量控制|quality control|qc",
    "降维|dimensionality reduction|pca|umap|t sne",
    "聚类|clustering",
    "细胞注释|细胞类型注释|cell annotation|cell type annotation",
    "转录组|transcriptomics|rna seq|rnaseq",
    "差异表达|differential expression|differentially expressed",
    "通路富集|富集分析|pathway enrichment|gene set enrichment|gsea",
    "基因组|genome|genomics",
    "分子对接|molecular docking|ligand docking",
    "生存分析|survival|kaplan meier",
    "统计分析|statistical analysis|statistics",
    "样本量|统计功效|sample size|statistical power",
    "可视化|绘图|画图|visualize|visualization|visualizations|plotting|plots",
    "热图|heatmap|heatmaps|heat map",
    "散点图|scatterplot|scatter plot|scatterplots",
    "文献综述|系统综述|literature review|systematic review",
    "文献检索|检索文献|搜索文献|找文献|查文献|查找论文|搜索论文|检索论文|literature search|search papers|find papers|find a paper|searching for papers",
    "引用|引文|参考文献|citation|citations|check references|verify references|citekeys",
    "证据|evidence",
    "文献库|bibliography|library records",
    "知识库|知识卡片|维基|wiki",
    "论文写作|学术写作|scientific writing|academic writing",
    "同行评审|审稿|peer review",
    "实验设计|研究设计|设计类型|配对设计|experimental design|study design|paired design|design experiments",
    "幻灯片|演示文稿|ppt|pptx|slides|presentation",
    "电子表格|工作簿|spreadsheet|excel|xlsx",
    "流程图|flowchart|flow chart",
    "浏览器|内置浏览器|桌面浏览器|打开网页|网页截图|截图网页|网页交互|填表|表单填写|browser|desktop browser|browser tab|web page|webpage|screenshot|fill form",
    "代码审查|代码评审|code review|review code",
    "单元测试|unit test|unit tests|unit testing",
    "翻译|translate|translation",
    "编排|多代理|多智能体|跨harness|acp调度|调度harness|调度代理|代理任务|其他harness|另一个harness|另一个agent|其他agent|其他代理|其他会话|同workspace|同工作区|工作区其他|agent活动|代理活动|不同harness|委派|分派|交接|切换harness|并行代理|工作树|orchestrate|orchestration|cross harness|multi agent|acp harness|acp harnesses|another harness|other harness|different harness|other agent|other agents|peer agent|peer agents|sibling session|sibling sessions|agent activity|workspace agents|delegate|delegated|delegation|dispatch|handoff|hand off|second opinion|worktree|worktrees|fan out",
];

// Actions alone are too general to trigger a topic match.
const ACTIONS: &[&str] = &[
    "check citations|check references|检查|核查|核实|核验|核对|查证|verify|verification|validate",
    "导入|入库|import|save papers",
];

fn concept_vector(text: &str, description: bool) -> Vec<f32> {
    let normalized = text.replace(['-', '_'], " ");
    let mut vector: Vec<_> = CONCEPTS
        .iter()
        .chain(ACTIONS)
        .map(|aliases| {
            let pos = aliases
                .split('|')
                .filter_map(|term| term_position(&normalized, term))
                .min();
            match pos {
                None => 0.,
                // A mention buried in a long description may be incidental.
                Some(i) if description && i > 120 => 0.65,
                Some(_) => 1.,
            }
        })
        .collect();
    if !description && !vector[..CONCEPTS.len()].contains(&1.) {
        vector.fill(0.);
    }
    vector
}

pub(super) fn term_position(text: &str, term: &str) -> Option<usize> {
    text.match_indices(term).find_map(|(i, _)| {
        let boundary = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
        (!term.is_ascii()
            || (!text[..i].ends_with(boundary) && !text[i + term.len()..].starts_with(boundary)))
        .then_some(i)
    })
}

// Negations take precedence over both an exact name and a high topic score.
fn negates(prefix: &str) -> bool {
    let prefix = &prefix[prefix.ceil_char_boundary(prefix.len().saturating_sub(48))..];
    let prefix = prefix.trim_end_matches([' ', '$', '/', '`', '"', '\'']);
    let clause = prefix
        .rsplit([',', '.', ';', '。', '，', '；', '\n'])
        .next()
        .unwrap_or_default();
    let nearby = |words: &str| {
        words.split('|').any(|word| {
            clause.rsplit_once(word).is_some_and(|(before, after)| {
                (!word.is_ascii()
                    || (!before.ends_with(|c: char| c.is_ascii_alphanumeric())
                        && !after.starts_with(|c: char| c.is_ascii_alphanumeric())))
                    && after.len() <= 24
            })
        })
    };
    // Standing instructions such as “never skip skills” or “不要忽略技能”
    // ask for active use, even though each contains a negation.
    let prohibit = nearby(
        "don't|do not|don’t|never|without|not|no|不要|不使用|别用|请勿|不允许|不需要|无需|不用|禁止|不调用",
    );
    let omit = nearby("skip|avoid|ignore|disable|忽略|避免|跳过|禁用");
    if nearby("forget|忘记") {
        return false;
    }
    prohibit != omit
}

pub(crate) fn opts_out(prompt: &str) -> bool {
    let prompt = prompt.to_ascii_lowercase();
    ["skill", "技能"].iter().any(|term| {
        prompt
            .match_indices(term)
            .any(|(i, _)| negates(&prompt[..i]))
    })
}

fn terms(text: &str) -> Vec<&str> {
    // Exclude common request words even for tiny catalogs with unreliable IDF.
    static STOP: std::sync::LazyLock<HashSet<&str>> = std::sync::LazyLock::new(|| {
        "the and for are your you can could would how about this that these those what when where
         with from our all any its into which please help want need use using used tasks task skill
         skills tool tools give make get create provide show explain work check file files text data
         analysis analyze code run write more results example examples only summary read faster
         install package function tests test find search paper week verify validate import
         continue thanks proceed next previous step steps again looks good done okay
         fix problems problem wrong error errors changes details describe try answer refactor
         继续 上一 下一 一步 好的 谢谢 再试 一次 可以 帮我 这个 这些 如何 怎么 需要 进行
         数据 分析 处理 结果 任务 文件 问题 项目 一下 详细 说明 解释 方法 例子 代码 脚本"
            .split_ascii_whitespace()
            .collect()
    });
    let mut terms = Vec::new();
    for word in text.split(|c: char| !c.is_ascii_alphanumeric()) {
        if word.len() >= 3 && word.bytes().any(|b| b.is_ascii_alphabetic()) && !STOP.contains(word)
        {
            terms.push(word);
        }
    }
    for run in text.split(|c: char| !('\u{3400}'..='\u{9fff}').contains(&c)) {
        // In this range a scalar has exactly three UTF-8 bytes.
        let mut previous_stop = false;
        for (i, _) in run.char_indices().skip(1) {
            let pair = &run[i - 3..i + 3];
            // Exclude both halves of a stop word. Otherwise adjacent
            // words like “分析数据” still contribute the spurious “析数”.
            let stop = STOP.contains(pair);
            let next_stop = run.get(i..i + 6).is_some_and(|s| STOP.contains(s));
            if !previous_stop && !stop && !next_stop {
                terms.push(pair);
            }
            previous_stop = stop;
        }
    }
    terms
}

/// BM25 on exact terms. The general-purpose BM25 embedder hashes ASCII
/// n-grams, which loses CJK text and can give unrelated short queries hits.
fn bm25(tf: usize, df: usize, count: usize, relative_length: f32) -> f32 {
    let idf = ((count as f32 + 1.) / (df as f32 + 0.5)).ln();
    let tf = tf as f32;
    idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * relative_length))
}

pub(super) fn needs_embeddings(prompt: &str, candidates: &[Candidate]) -> bool {
    let lower = prompt.to_ascii_lowercase();
    !candidates.is_empty()
        && !opts_out(&lower)
        && !terms(&lower).is_empty()
        && !candidates
            .iter()
            .any(|skill| term_position(&lower, &skill.name.to_ascii_lowercase()).is_some())
}

pub(crate) fn rank_skills<'a>(
    prompt: &str,
    candidates: &'a [Candidate],
    dense: &HashMap<String, f32>,
    mut eligible: impl FnMut(&Candidate) -> bool,
) -> Vec<&'a Candidate> {
    if candidates.is_empty() || opts_out(prompt) {
        return vec![];
    }

    let prompt = prompt
        .chars()
        .take(4096)
        .collect::<String>()
        .to_ascii_lowercase();
    let mut seen = HashSet::new();
    let mut named = Vec::new();
    let mut has_name = false;
    let mut documents = Vec::new();
    for candidate in candidates {
        let name = candidate.name.to_ascii_lowercase();
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        if let Some(position) = term_position(&prompt, &name) {
            has_name = true;
            if !negates(&prompt[..position]) {
                named.push((position, candidate));
            }
            continue;
        }
        let description = candidate.description.as_deref().unwrap_or_default();
        let mut summary = name;
        summary.push(' ');
        summary.extend(description.chars().take(1024));
        summary.make_ascii_lowercase();
        documents.push((candidate, summary));
    }
    if has_name {
        named.sort_by_key(|&(i, _)| i);
        return named
            .into_iter()
            .filter(|(_, c)| eligible(c))
            .take(MAX_RESULTS)
            .map(|(_, c)| c)
            .collect();
    }

    let query: HashSet<_> = terms(&prompt).into_iter().collect();
    let concepts = concept_vector(&prompt, false);
    let active: f32 = concepts.iter().sum();
    if documents.is_empty() || (query.is_empty() && active == 0.) {
        return vec![];
    }

    let mut df = HashMap::new();
    let mut total_len = 0;
    let mut hits = Vec::new();
    for (candidate, text) in &documents {
        let words = terms(text);
        total_len += words.len();
        let mut tf = BTreeMap::new();
        for &word in &words {
            if query.contains(word) {
                *tf.entry(word).or_insert(0) += 1;
            }
        }
        for &word in tf.keys() {
            *df.entry(word).or_insert(0) += 1;
        }
        let similarity = if active > 0. {
            let doc = concept_vector(text, true);
            let overlap: f32 = concepts.iter().zip(&doc).map(|(x, y)| x * y).sum();
            // Reward coverage of the actual request. A narrow skill matching
            // one of several concepts should not beat a complete workflow.
            let cosine = text_embedding::cosine(&concepts, &doc).unwrap_or_default();
            0.7 * overlap / active + 0.3 * cosine
        } else {
            0.
        };
        // Cosines in the background range should not trigger a suggestion.
        // A strong cross-language match can qualify without lexical overlap.
        let semantic = dense.get(&candidate.name).copied().unwrap_or_default();
        let similarity = similarity.max(((semantic - 0.5) * 4.).clamp(0., 1.));
        if similarity > 0. || !tf.is_empty() {
            hits.push((*candidate, words.len(), tf, similarity));
        }
    }

    let count = documents.len();
    let average = total_len.max(1) as f32 / count as f32;
    let mut ranked = Vec::new();
    for (candidate, length, tf, similarity) in hits {
        // Accumulate in term order so tied scores are stable across runs.
        let lexical = tf
            .iter()
            .map(|(&word, &frequency)| bm25(frequency, df[word], count, length as f32 / average))
            .sum::<f32>();
        // Require more than an incidental overlap. A single distinctive
        // keyword can still match an exact technical term in a description.
        let distinctive = tf
            .keys()
            .any(|&word| word.len() >= 5 && (df[word] == 1 || df[word] * 20 <= count));
        // A multi-concept prompt needs coverage of the task, not just
        // shared words such as "single" and "cell".
        if similarity >= 0.6
            || (active < 2. && tf.len() >= 2)
            || (active == 0. && distinctive && query.len() <= 3)
        {
            let score = similarity + lexical / (lexical + 3.);
            ranked.push((score, candidate));
        }
    }
    ranked.sort_by(|(a, x), (b, y)| b.total_cmp(a).then_with(|| x.name.cmp(&y.name)));
    // Check file policies only for promising candidates. Disabled skills
    // should not set the cutoff or occupy a place in the result.
    let mut cutoff = 0.;
    let mut matches = Vec::new();
    for (score, candidate) in ranked {
        if score < cutoff || matches.len() == MAX_RESULTS {
            break;
        }
        if eligible(candidate) {
            if matches.is_empty() {
                cutoff = score * 0.8;
            }
            matches.push(candidate);
        }
    }
    matches
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rank(prompt: &str, skills: &[(&str, &str)]) -> Vec<String> {
        let candidates: Vec<_> = skills
            .iter()
            .map(|(name, description)| Candidate {
                name: (*name).to_string(),
                description: Some((*description).to_string()),
                ..Default::default()
            })
            .collect();
        rank_skills(prompt, &candidates, &HashMap::new(), |_| true)
            .iter()
            .map(|c| c.name.clone())
            .collect()
    }

    #[test]
    fn paired_study_design_matches_an_english_skill_description() {
        assert_eq!(
            rank(
                "配对设计的定义是什么",
                &[
                    (
                        "experimental-design",
                        "Helps choose a study design and assign subjects."
                    ),
                    ("imagegen", "Generate images.")
                ]
            ),
            ["experimental-design"]
        );
    }

    #[test]
    fn dense_matches_can_bridge_unseen_concepts_but_not_overrule_explicit_names() {
        let skills = ["denoise", "restore"].map(|name| Candidate {
            name: name.into(),
            ..Default::default()
        });
        let scores = HashMap::from([("denoise".to_string(), 0.74), ("restore".to_string(), 0.48)]);
        assert!(needs_embeddings("给录音降噪", &skills));
        assert!(!needs_embeddings("Use restore", &skills));
        assert!(!needs_embeddings("continue", &skills));
        for (text, expected) in [("给录音降噪", "denoise"), ("Use restore", "restore")] {
            let results = rank_skills(text, &skills, &scores, |_| true);
            assert_eq!(results.len(), 1);
            assert_eq!(results[0].name, expected);
        }
    }

    #[test]
    fn names_take_priority_with_word_boundaries_and_input_order() {
        let candidates = [
            ("layout", "render a chart"),
            ("chart", "render a chart"),
            ("CHART", "other"),
            ("art", "paint a picture"),
            ("draw", "render a chart"),
        ];
        assert_eq!(
            rank("请用 $CHART 和 layout 作图", &candidates),
            ["chart", "layout"]
        );
        assert!(rank("flowcharting", &candidates).is_empty());
        assert_eq!(rank("use draw, not chart", &candidates), ["draw"]);
        assert!(rank("不要使用 chart 来作图", &candidates).is_empty());
    }

    #[test]
    fn respects_opt_out_even_with_explicit_names() {
        for text in [
            "Don't use any skills, even $scanpy",
            "Check citations without using skills",
            "不要调用任何技能，分析单细胞",
            "Please ignore all skills",
            "分析单细胞，别用 Skill",
        ] {
            assert!(opts_out(text), "{text}");
            assert!(rank(text, &[("scanpy", "single-cell analysis")]).is_empty());
        }
        for text in [
            "Please use normal skill selection",
            "Never skip skills",
            "Do not forget to load skills",
            "不要忽略技能",
        ] {
            assert!(!opts_out(text), "{text}");
        }
    }

    #[test]
    fn cross_language_coverage_beats_incidental_topic_overlap() {
        let candidates = [
            ("velocity", "RNA velocity for single cell data"),
            ("scanpy", "Single-cell QC, PCA/UMAP and clustering"),
            ("atlas", "Reference atlas for single-cell RNA-seq"),
            ("series", "Time series clustering"),
        ];
        assert_eq!(
            rank("请对单细胞数据进行质控、降维和聚类", &candidates),
            ["scanpy"]
        );
        assert_eq!(
            rank("Cluster single-cell data with QC and UMAP", &candidates),
            ["scanpy"]
        );
    }

    #[test]
    fn separates_read_and_update_topics_in_the_same_domain() {
        let candidates = [
            (
                "verify-card",
                "Verify citations and evidence in a Wiki card",
            ),
            (
                "save-card",
                "Import literature and update a Wiki card with citations",
            ),
        ];
        assert_eq!(rank("请核实 Wiki 里的引用", &candidates), ["verify-card"]);
        assert_eq!(rank("将文献导入知识库", &candidates), ["save-card"]);
    }

    #[test]
    fn lexical_scoring_works_outside_the_vocabulary_and_caps_ties() {
        let candidates = [
            ("runoff", "sediment runoff erosion runoff"),
            ("marine", "sediment transport"),
            ("soil", "sediment transport erosion"),
            ("weather", "pressure temperature"),
            ("catalog", "处理雷达回波"),
        ];
        assert_eq!(rank("sediment transport erosion", &candidates)[0], "soil");
        assert_eq!(rank("自动提取雷达回波", &candidates), ["catalog"]);
        assert_eq!(rank("pressure", &candidates), ["weather"]);
        assert_eq!(
            rank(
                "motor torque",
                &[
                    ("z", "motor torque"),
                    ("c", "motor torque"),
                    ("a", "motor torque"),
                    ("b", "motor torque")
                ]
            ),
            ["a", "b", "c"]
        );
    }

    #[test]
    fn orchestration_prompts_match_across_chinese_and_english() {
        let candidates = [
            (
                "autonomics-orchestration",
                "Orchestrate, schedule, and run multi-turn conversations or delegated agent tasks across external Autonomics ACP harnesses via the local daemon HTTP API, and inspect peer agent sessions or activity in the same workspace.",
            ),
            (
                "autonomics-wiki",
                "Interact with the local Autonomics Wiki daemon HTTP API.",
            ),
            ("scanpy", "Single-cell QC, PCA/UMAP and clustering"),
        ];
        for prompt in [
            "请委派另一个 harness 帮我评审这个架构方案",
            "把当前任务拆成多个工作树并行处理，通过 ACP 调度不同 harness",
            "把会话交接给其他 harness 继续推进",
            "查询同 workspace 下其他 agent 的活动",
            "看看同工作区其他代理现在在做什么",
            "Delegate this subtask to another harness and get a second opinion",
            "Orchestrate a multi-agent cross-harness discussion across worktrees",
            "Check what other agents in this workspace are doing",
        ] {
            assert_eq!(
                rank(prompt, &candidates),
                ["autonomics-orchestration"],
                "{prompt}"
            );
        }
        for unrelated in [
            "请帮我修改这个函数的返回值",
            "Refactor this helper function locally",
            "请帮我做代码审查",
        ] {
            assert!(
                !rank(unrelated, &candidates).contains(&"autonomics-orchestration".to_string()),
                "should not match unrelated prompt: {unrelated}"
            );
        }
    }

    #[test]
    fn browser_prompts_match_across_chinese_and_english() {
        let candidates = [
            (
                "autonomics-browser",
                "Control, inspect, and verify live web pages in the built-in Autonomics desktop browser via the autonomics browser CLI (snapshot, read, screenshot, click, fill, wait, dialog).",
            ),
            (
                "autonomics-wiki",
                "Interact with the local Autonomics Wiki daemon HTTP API.",
            ),
            ("scanpy", "Single-cell QC, PCA/UMAP and clustering"),
        ];
        for prompt in [
            "请用内置浏览器打开这个网页并截图看看渲染效果",
            "检查当前浏览器标签页里的表单并填表提交",
            "Inspect the shared browser tab and take a screenshot of the web page",
            "Use autonomics browser to click the button and read the rendered page",
        ] {
            assert_eq!(
                rank(prompt, &candidates),
                ["autonomics-browser"],
                "{prompt}"
            );
        }
        for unrelated in [
            "请帮我修改这个函数的返回值",
            "Send a curl request to the local JSON API",
        ] {
            assert!(
                !rank(unrelated, &candidates).contains(&"autonomics-browser".to_string()),
                "should not match unrelated prompt: {unrelated}"
            );
        }
    }

    #[test]
    fn unrelated_or_vague_turns_leave_no_suggestion() {
        let candidates = [
            ("report", "请帮我分析这个问题，处理数据后继续上一步"),
            (
                "demo",
                "Please continue to refactor code when it looks good",
            ),
            ("check-citations", "Verify the references and summary"),
            ("save-data", "Import and analyze results"),
        ];
        for text in [
            "谢谢，继续",
            "继续上一步",
            "好的，谢谢",
            "请帮我分析这个问题",
            "请帮我分析数据",
            "please continue",
            "refactor code",
            "looks good",
            "please help analyze this data",
            "verify that tests pass",
            "import os",
            "how is the weather?",
        ] {
            assert!(rank(text, &candidates).is_empty(), "{text}");
        }
    }
}
