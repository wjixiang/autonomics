use std::io::{self, Read};

use base64::Engine as _;
use bib_base::RustPdfExtractor;
use serde_json::json;

const MAX_INPUT_BYTES: u64 = 128 * 1024 * 1024;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut pdf = Vec::new();
    io::stdin()
        .take(MAX_INPUT_BYTES + 1)
        .read_to_end(&mut pdf)?;
    if pdf.len() as u64 > MAX_INPUT_BYTES {
        return Err("PDF exceeds the input limit".into());
    }
    let result = RustPdfExtractor::extract_native(pdf).await?;
    let images: Vec<_> = result
        .images
        .into_iter()
        .map(|image| {
            json!({
                "name": image.name,
                "data": base64::engine::general_purpose::STANDARD.encode(image.data),
            })
        })
        .collect();
    serde_json::to_writer(
        io::stdout().lock(),
        &json!({
            "text": result.text, "format": "plain", "extractor": result.extractor,
            "structure": result.structure, "images": images,
        }),
    )?;
    Ok(())
}
