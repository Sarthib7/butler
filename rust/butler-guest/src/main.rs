use std::io::{BufRead, BufReader, Read, Result as IoResult, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use vsock::{VsockAddr, VsockListener, VsockStream, VMADDR_CID_ANY};

const PORT: u32 = 5000;
const MAX_LINE_BYTES: usize = 1024;
const MAX_CONNECTIONS: usize = 8;

fn handle_connection(stream: VsockStream) -> IoResult<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut writer = stream;
    loop {
        let mut line = String::new();
        let count = (&mut reader)
            .take((MAX_LINE_BYTES + 1) as u64)
            .read_line(&mut line)?;
        if count == 0 {
            return Ok(());
        }
        if count > MAX_LINE_BYTES {
            writer.write_all(b"error:line-too-long\n")?;
            return Ok(());
        }
        match line.trim() {
            "ping" => writer.write_all(b"pong\n")?,
            command => writer.write_all(format!("unknown:{command}\n").as_bytes())?,
        }
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let listener = VsockListener::bind(&VsockAddr::new(VMADDR_CID_ANY, PORT))?;
    eprintln!("butler-guest listening on vsock port {PORT}");
    let active_connections = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                eprintln!("connection from {:?}", stream.peer_addr());
                let count = active_connections.fetch_add(1, Ordering::SeqCst);
                if count >= MAX_CONNECTIONS {
                    active_connections.fetch_sub(1, Ordering::SeqCst);
                    eprintln!("connection limit reached");
                    drop(stream);
                    continue;
                }
                let active = Arc::clone(&active_connections);
                std::thread::spawn(move || {
                    if let Err(error) = handle_connection(stream) {
                        eprintln!("connection failed: {error}");
                    }
                    active.fetch_sub(1, Ordering::SeqCst);
                });
            }
            Err(error) => eprintln!("accept failed: {error}"),
        }
    }
    Ok(())
}
