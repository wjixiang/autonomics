# SciFleet 部署与回滚

以下命令从仓库根目录运行。源码构建使用 Node.js 24 和仓库固定的 Rust 工具链。部署脚本只依赖 Python 3 标准库。部署有状态网关前，先验证状态库、文献库、Wiki 和独立存储的备份可以恢复。

## 选择前端模式

默认的 `scifleet serve` 使用内嵌工作台。首次构建先执行 `npm ci --prefix apps/gui`。运行 `python3 scripts/deploy.py gateway` 会构建内嵌工作台和 Release CLI，生成 Cargo timings 报告。这个命令不安装 Worker，也不会重启现有网关。

长期运行的服务器可以选择外部工作台。首次使用需要支持该模式的网关，并在启动前设置绝对路径。以下示例适用于新实例。已有实例应先安排维护窗口，避免与现有服务争用状态目录或端口。

```bash
export SCIFLEET_GUI_DIR="$HOME/.local/share/scifleet/gui"
python3 scripts/deploy.py gui
scifleet serve
curl -fsS http://127.0.0.1:8765/api/version
```

之后只改 GUI 时，在同一环境执行 `python3 scripts/deploy.py gui`。已构建的完整目录可以用 `python3 scripts/deploy.py gui --dist apps/gui/dist` 发布。比较输出的摘要与运行中接口的 `gui` 字段，然后刷新浏览器。内嵌模式下该字段为首页摘要。通过发布流程或 gateway 命令构建的二进制还记录构建时的 Git 提交，本地未提交修改不会计入提交 ID。

- `python3 scripts/deploy.py status` 校验磁盘上的当前清单和所有文件。
- `python3 scripts/deploy.py rollback` 校验并切回上一份清单。
- 清单 API 版本目前为 1。需要不兼容的接口时，同时调整发布器与网关的版本约束。
- 发布器按内容摘要存储资源，最后替换 `current.json`。旧页面仍可请求上一版的哈希资源。超过一次切换的旧页面可能需要刷新。对象不会自动删除，应监控磁盘占用。
- 只允许可信发布者写入 GUI 目录。外部资源与 API 同源。清单损坏时首页和就绪检查会失败。重新发布完整产物或回滚即可恢复。
- 若发布器异常退出，请先确认没有发布进程，再清理空的 `.publish` 锁目录。

## Linux 用户服务

将服务器包安装到默认目录后，可以使用 systemd 托管前台模式。已有独立后台网关时，先确认任务已结束并停止该实例。使用 systemd 后应用 systemctl 控制进程。

```bash
install -Dm644 infra/systemd/scifleet.service "$HOME/.config/systemd/user/scifleet.service"
systemctl --user daemon-reload
systemctl --user enable --now scifleet.service
systemctl --user status scifleet.service
```

可在 `~/.config/scifleet/service.env` 设置 `SCIFLEET_GUI_DIR`、`SCIFLEET_STATE_DIR` 等变量。使用完整绝对路径，服务文件不会展开 shell 变量。服务使用用户管理器的 PATH，需确保所用 Agent 程序可见。若使用自定义安装位置，需要修改服务的 ExecStart。查看日志可运行 `journalctl --user -u scifleet.service`。

### 受控升级

仅适用于已采用版本目录、由上述 Linux 用户服务托管、绑定 127.0.0.1 的网关。部署命令和用户服务应使用相同的安装目录、端口、状态目录和令牌。若沿用旧版状态目录，显式指定 `SCIFLEET_STATE_DIR`。

```bash
bash scripts/install.sh --stage
python3 scripts/deploy.py activate
```

第一步下载并校验候选版本，保留当前入口。第二步检查进程、就绪状态和存储兼容标记，尝试排空后切换版本并重启。检测到活动会话或任务时，恢复接收请求并退出。待会话关闭和任务结束后再次执行 activate。新进程在重启后 45 秒内未就绪时，工具尝试停止服务、切回旧版本并重启。升级仍返回失败，检查日志和旧版本的就绪状态。

排空时，受认证的 `PUT /api/v1/gateway/drain` 接受 JSON 布尔值。传入 true 暂停任务调度和大部分 ACP、任务写请求，保留查询、取消、停止和权限应答。GET 同路径可查看状态。传入 false 恢复调度。排空不会冻结文献库、Wiki、外部进程或所有后台写入。升级前应另外确认没有导入、索引重建或其他长时间写操作。

`GET /api/health` 检查 HTTP 存活。`GET /api/ready` 检查地址已绑定、未排空、未关闭以及工作台首页可读取。它不执行完整的数据库一致性检查。

## 版本与数据

Linux 和 macOS 服务端使用安装目录下的 `.scifleet-releases` 保存版本，入口通过 `.scifleet-current` 指向同一组程序和 Worker。传统的 `bash scripts/install.sh --update` 会直接切换磁盘入口，运行中的 Unix 进程需另行重启。手动回退时先停止服务，执行 `bash scripts/install.sh --rollback`，再启动并检查版本。首次从平铺安装迁移时尚无可回滚的版本目录。Windows 继续使用 PowerShell 安装和替换流程。

`infra/storage-epoch` 是发布维护者声明的磁盘格式兼容代号。引入旧版本无法读取的数据变更时必须递增。自动激活和回滚要求两端具有相同的有效代号。这个检查无法判断实际数据库是否完好，也不会撤销迁移。缺失标记或跨代升级应先在隔离的备份副本上验证迁移和恢复，再安排维护。

## 持续集成和发布

标签构建共享 GUI 产物，三平台分别编译 CLI，原生 CPU 和 GPU Worker 并行构建。主分支上的原生源码、许可证或 Worker 工作流变更会预热原生缓存。可在默认分支手动运行 Release binaries 预热 Rust 和原生缓存，手动触发不会发布。改变工具链或 SDK 时更新工作流中的原生缓存版本。构建耗时报告以 timings 开头的 artifact 保存。正式发布前执行包检查、安装、启动、重启及升级验证。若最近 50 个发布中没有同平台稳定版 SciFleet 包，仍验证本地候选包，跳过跨版本测试。带连字符的标签创建预发布版。同标签不会覆盖已发布文件。

本地验证可运行以下命令。测试使用临时 HOME、独立状态目录和随机回环端口，systemd 切换使用模拟进程管理器。

```bash
npm --prefix apps/gui run build:gateway
cargo build --locked -p scifleet
SCIFLEET_TEST_BINARY="$PWD/target/debug/scifleet" python3 scripts/test_deploy.py
cargo test --locked -p gateway --lib
cargo test --locked -p scifleet --bin scifleet serve_
```
