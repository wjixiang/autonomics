//! The executable is a trusted application sidecar. Installation never writes code.
use crate::native::{Result, TOKENIZER, WEIGHTS};
use std::{path::Path, process::Stdio, time::Duration};
use tokenizers::Tokenizer;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    time::timeout,
};

pub(super) struct Worker {
    child: Child,
    tokenizer: Tokenizer,
    serial: u32,
    pub threads: u32,
    pub gpu: bool,
}

impl Worker {
    pub fn pid(&self) -> Option<u32> {
        self.child.id()
    }

    pub async fn open(exe: &Path, dir: &Path, threads: u32, gpu: bool) -> Result<Self> {
        let path = dir.join(TOKENIZER);
        let tokenizer = tokio::task::spawn_blocking(move || Tokenizer::from_file(path))
            .await
            .map_err(|_| "tokenizer_failed")?
            .map_err(|_| "tokenizer_invalid")?;
        let mut cmd = Command::new(exe);
        cmd.env_clear()
            .kill_on_drop(true)
            .current_dir(dir)
            .arg(WEIGHTS)
            .arg(threads.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            cmd.creation_flags(0x08000000);
            if let Some(root) = std::env::var_os("SystemRoot") {
                cmd.env("SystemRoot", root);
            }
        }
        let child = cmd.spawn().map_err(|_| "worker_start_failed")?;
        let mut worker = Self {
            child,
            tokenizer,
            serial: 0,
            threads,
            gpu,
        };
        let protocol = if gpu { 2 } else { 1 };
        if worker.read(7).await? != [protocol, 13729, 1024, 512, 4, 1024, 151643] {
            return Err("worker_incompatible");
        }
        Ok(worker)
    }

    pub async fn close(mut self) {
        drop(self.child.stdin.take());
        if timeout(Duration::from_secs(2), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }

    async fn read(&mut self, len: usize) -> Result<Vec<u32>> {
        let pipe = self.child.stdout.as_mut().ok_or("worker_closed")?;
        if pipe.read_u32_le().await.map_err(|_| "worker_exited")? as usize != len {
            return Err("bad_frame");
        }
        let mut data = vec![0; len * 4];
        pipe.read_exact(&mut data)
            .await
            .map_err(|_| "worker_exited")?;
        Ok(data
            .chunks_exact(4)
            .map(|w| u32::from_le_bytes(w.try_into().unwrap()))
            .collect())
    }

    pub fn encode(&self, text: &str) -> Result<Vec<u32>> {
        if text.trim().is_empty() {
            return Err("empty_input");
        }
        if text.len() > 65536 {
            return Err("input_too_long");
        }
        let encoded = self
            .tokenizer
            .encode(text, true)
            .map_err(|_| "tokenizer_failed")?;
        let ids = encoded.get_ids();
        if ids.len() > 512 {
            return Err("input_too_long");
        }
        if ids.last() != Some(&151643) {
            return Err("missing_eot");
        }
        Ok(ids.to_vec())
    }

    pub async fn run(&mut self, batch: &[Vec<u32>]) -> Result<Vec<Vec<f32>>> {
        self.serial = self.serial.wrapping_add(1);
        let mut frame = vec![0, self.serial, batch.len() as u32];
        for (i, ids) in batch.iter().enumerate() {
            frame.extend([i as u32, ids.len() as u32]);
            frame.extend(ids);
        }
        frame[0] = frame.len() as u32 - 1;
        let bytes: Vec<_> = frame.into_iter().flat_map(u32::to_le_bytes).collect();
        self.child
            .stdin
            .as_mut()
            .ok_or("worker_closed")?
            .write_all(&bytes)
            .await
            .map_err(|_| "worker_exited")?;
        let words = self.read(2 + 1025 * batch.len()).await?;
        if words[..2] != [self.serial, batch.len() as u32] {
            return Err("response_mismatch");
        }
        let mut outputs = Vec::new();
        for (i, seq) in words[2..].chunks_exact(1025).enumerate() {
            if seq[0] != i as u32 {
                return Err("sequence_mismatch");
            }
            let v: Vec<_> = seq[1..].iter().copied().map(f32::from_bits).collect();
            let norm = v.iter().map(|x| x * x).sum::<f32>();
            if !norm.is_finite() || (norm - 1.).abs() > 0.001 {
                return Err("invalid_embedding");
            }
            outputs.push(v);
        }
        Ok(outputs)
    }

    pub async fn smoke(&mut self) -> Result<()> {
        let a = self.encode("test")?;
        let b = self.encode("单细胞 RNA-seq")?;
        if a != [1944, 151643] || b != [23990, 102150, 40114, 7806, 80, 151643] {
            return Err("tokenizer_mismatch");
        }
        let one = self.run(std::slice::from_ref(&a)).await?;
        let pair = self.run(&[b, a]).await?;
        let cosine = |x: &[f32], y: &[f32]| x.iter().zip(y).map(|(x, y)| x * y).sum::<f32>();
        if cosine(&one[0], &pair[1]) < 0.999 || cosine(&pair[0], &pair[1]) > 0.9999 {
            return Err("isolation_failed");
        }
        Ok(())
    }
}
