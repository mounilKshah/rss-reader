use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportedPdfResult {
  file_name: String,
  relative_path: String,
  absolute_uri: String,
  file_size: u64,
  mtime_ms: u64,
}

fn sanitize_pdf_filename(raw_name: &str) -> String {
  let cleaned: String = raw_name
    .trim()
    .trim_start_matches('.')
    .chars()
    .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
    .collect();

  if cleaned.is_empty() {
    let ts = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .map(|d| d.as_millis())
      .unwrap_or(0);
    return format!("document-{ts}.pdf");
  }

  if cleaned.to_lowercase().ends_with(".pdf") {
    cleaned
  } else {
    format!("{cleaned}.pdf")
  }
}

fn resolve_unique_pdf_destination(dest_dir: &Path, safe_name: &str) -> (String, PathBuf) {
  let stem = safe_name
    .strip_suffix(".pdf")
    .or_else(|| safe_name.strip_suffix(".PDF"))
    .unwrap_or(safe_name);
  let stem = if stem.is_empty() { "document" } else { stem };

  let mut candidate_name = format!("{stem}.pdf");
  let mut candidate_path = dest_dir.join(&candidate_name);
  let mut counter: u32 = 1;
  while candidate_path.exists() {
    candidate_name = format!("{stem}-{counter}.pdf");
    candidate_path = dest_dir.join(&candidate_name);
    counter += 1;
  }

  (candidate_name, candidate_path)
}

#[tauri::command]
fn compute_partial_sha256(path: String) -> Result<String, String> {
  let mut file = File::open(&path).map_err(|e| e.to_string())?;
  let size = file.metadata().map_err(|e| e.to_string())?.len();
  let mut hasher = Sha256::new();

  let chunk = 65_536u64.min(size) as usize;
  if chunk > 0 {
    let mut buf = vec![0u8; chunk];
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    hasher.update(&buf);

    if size > 65_536 {
      file
        .seek(SeekFrom::End(-(chunk as i64)))
        .map_err(|e| e.to_string())?;
      file.read_exact(&mut buf).map_err(|e| e.to_string())?;
      hasher.update(&buf);
    }
  }

  hasher.update(size.to_le_bytes());
  Ok(hex::encode(hasher.finalize())[..16].to_string())
}

#[tauri::command]
fn allow_pdf_directory(app: tauri::AppHandle, dir: String) -> Result<(), String> {
  let pdfs_dir = PathBuf::from(dir);
  if !pdfs_dir.exists() {
    fs::create_dir_all(&pdfs_dir).map_err(|e| e.to_string())?;
  }
  app
    .asset_protocol_scope()
    .allow_directory(&pdfs_dir, true)
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn import_pdf_file(
  app: tauri::AppHandle,
  src_path: String,
  dest_dir: String,
) -> Result<ImportedPdfResult, String> {
  let src = PathBuf::from(&src_path);
  if !src.is_file() {
    return Err(format!("Selected PDF file does not exist: {src_path}"));
  }

  let dest_root = PathBuf::from(&dest_dir);
  if !dest_root.exists() {
    fs::create_dir_all(&dest_root).map_err(|e| e.to_string())?;
  }
  app
    .asset_protocol_scope()
    .allow_directory(&dest_root, true)
    .map_err(|e| e.to_string())?;

  let raw_name = src
    .file_name()
    .and_then(|n| n.to_str())
    .unwrap_or("document.pdf");
  let safe_name = sanitize_pdf_filename(raw_name);
  let (file_name, dest_path) = resolve_unique_pdf_destination(&dest_root, &safe_name);

  let now_ms = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_millis())
    .unwrap_or(0);
  let tmp_path = dest_root.join(format!(".import-{now_ms}.tmp"));

  if let Err(err) = fs::copy(&src, &tmp_path) {
    let _ = fs::remove_file(&tmp_path);
    return Err(format!("Failed to copy PDF: {err}"));
  }
  if let Err(err) = fs::rename(&tmp_path, &dest_path) {
    let _ = fs::remove_file(&tmp_path);
    return Err(format!("Failed to finalize imported PDF: {err}"));
  }

  let meta = fs::metadata(&dest_path).map_err(|e| e.to_string())?;
  let mtime_ms = meta
    .modified()
    .ok()
    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
    .map(|d| d.as_millis() as u64)
    .unwrap_or(now_ms as u64);

  Ok(ImportedPdfResult {
    relative_path: format!("pdfs/{file_name}"),
    file_name,
    absolute_uri: dest_path.to_string_lossy().into_owned(),
    file_size: meta.len(),
    mtime_ms,
  })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_http::init())
    .invoke_handler(tauri::generate_handler![
      compute_partial_sha256,
      allow_pdf_directory,
      import_pdf_file
    ])
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }

      if let Ok(home) = app.path().home_dir() {
        let pdfs_dir = home.join("Sync").join("rss-sync").join("pdfs");
        let _ = fs::create_dir_all(&pdfs_dir);
        let _ = app.asset_protocol_scope().allow_directory(&pdfs_dir, true);
      }

      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::io::Write;

  #[test]
  fn compute_partial_sha256_matches_first_last_64kb_plus_le_size() {
    let temp_path = std::env::temp_dir().join("rss_reader_partial_sha_test.bin");
    let data = vec![42u8; 90_000];
    {
      let mut f = File::create(&temp_path).expect("create temp test file");
      f.write_all(&data).expect("write temp test file");
    }

    let got = compute_partial_sha256(temp_path.to_string_lossy().into_owned())
      .expect("compute_partial_sha256");

    let mut expected_hasher = Sha256::new();
    expected_hasher.update(&data[..65_536]);
    expected_hasher.update(&data[data.len() - 65_536..]);
    expected_hasher.update((data.len() as u64).to_le_bytes());
    let expected = hex::encode(expected_hasher.finalize())[..16].to_string();

    let _ = fs::remove_file(&temp_path);
    assert_eq!(got, expected);
  }
}
