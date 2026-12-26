#![cfg(not(target_arch = "wasm32"))]
use jvc_carrier::{Snapshot, read_directory};
use jvc_core::{Header, body_descriptor, canonical_value, identity_from_seed, sign_header};
use serde_json::json;
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn cli(directory: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_jvc"))
        .current_dir(directory)
        .args(args)
        .output()
        .unwrap()
}
fn success(output: Output) {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
fn fixture() -> (Snapshot, String, String) {
    let body = canonical_value(&json!({"name":"CLI fixture","bio":[],"links":[]})).unwrap();
    let descriptor = body_descriptor(&body).unwrap();
    let mut snapshot = Snapshot::new();
    let mut refused_event = String::new();
    for seed in [1u8, 2] {
        let mut previous = Vec::new();
        for nonce in [0u8, 1] {
            let event = sign_header(
                &[seed; 32],
                Header {
                    version: 1,
                    issuer: identity_from_seed(&[seed; 32]),
                    previous,
                    nonce: format!("{nonce:02x}").repeat(16),
                    action: if nonce == 0 {
                        json!({"kind":"identity.profile"})
                    } else {
                        json!({"kind":"identity.merge"})
                    },
                    content: (nonce == 0).then(|| descriptor.clone()),
                },
            )
            .unwrap();
            snapshot
                .insert_envelope(&event.canonical_envelope().unwrap())
                .unwrap();
            if seed == 1 && nonce == 0 {
                refused_event = event.id().to_owned();
            }
            previous = vec![event.id().to_owned()];
        }
    }
    snapshot.insert_body(&descriptor.hash, &body).unwrap();
    (snapshot, refused_event, descriptor.hash)
}

#[test]
fn cli_bare_outputs_and_private_policy_survive_process_reload() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (snapshot, refused_event, refused_body) = fixture();
    fs::write(root.join("records.jsonl"), snapshot.to_jsonl().unwrap()).unwrap();
    // Every output here is a bare relative name, without a leading ./.
    success(cli(
        root,
        &[
            "import",
            "records.jsonl",
            "--format",
            "jsonl",
            "--output",
            "full",
        ],
    ));
    assert_eq!(read_directory(root.join("full")).unwrap().events().len(), 4);
    fs::write(
        root.join("policy.json"),
        canonical_value(&json!({"refused_events":[refused_event],"refused_bodies":[refused_body]}))
            .unwrap(),
    )
    .unwrap();
    success(cli(
        root,
        &[
            "retain",
            "full",
            "--policy",
            "policy.json",
            "--output",
            "filtered",
        ],
    ));
    let saved =
        jvc_core::parse_json(&fs::read(root.join("filtered.retention-policy.json")).unwrap())
            .unwrap();
    assert_eq!(saved["refused_events"], json!([]));
    assert_eq!(
        saved["refused_issuers"],
        json!([identity_from_seed(&[1; 32])])
    );
    assert_eq!(saved["refused_bodies"], json!([refused_body]));
    let filtered = read_directory(root.join("filtered")).unwrap();
    assert_eq!(filtered.events().len(), 2);
    assert_eq!(filtered.manifest().unwrap().bodies.count, 0);
    for (left, right) in [
        ("filtered", "full"),
        ("full", "filtered"),
        ("filtered/", "full"),
    ] {
        let output = cli(root, &["merge", left, right, "--output", "blocked"]);
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("--policy FILE"));
        assert!(!root.join("blocked").exists());
        assert!(!root.join("blocked.retention-policy.json").exists());
    }
    success(cli(
        root,
        &[
            "merge",
            "filtered",
            "full",
            "--output",
            "remerged",
            "--policy",
            "filtered.retention-policy.json",
        ],
    ));
    assert_eq!(
        read_directory(root.join("remerged"))
            .unwrap()
            .to_files()
            .unwrap(),
        filtered.to_files().unwrap()
    );
    // A second merge process must explicitly carry the newly saved resolved policy.
    let output = cli(root, &["merge", "remerged", "full", "--output", "blocked"]);
    assert!(!output.status.success());
    success(cli(
        root,
        &[
            "merge",
            "remerged",
            "full",
            "--output",
            "reloaded",
            "--policy",
            "remerged.retention-policy.json",
        ],
    ));
    assert_eq!(
        read_directory(root.join("reloaded"))
            .unwrap()
            .to_files()
            .unwrap(),
        filtered.to_files().unwrap()
    );
    // Plain public inputs need no policy. An explicit empty policy can override a saved refusal.
    success(cli(root, &["merge", "full", "full", "--output", "plain"]));
    assert_eq!(
        read_directory(root.join("plain")).unwrap().events().len(),
        4
    );
    fs::write(root.join("override.json"), b"{}").unwrap();
    success(cli(
        root,
        &[
            "merge",
            "filtered",
            "full",
            "--output",
            "override",
            "--policy",
            "override.json",
        ],
    ));
    let overridden = read_directory(root.join("override")).unwrap();
    assert_eq!(overridden.events().len(), 4);
    assert_eq!(overridden.manifest().unwrap().bodies.count, 1);
}

#[cfg(unix)]
#[test]
fn cli_refuses_fifo_without_waiting_for_a_writer() {
    use std::{
        ffi::CString,
        os::unix::ffi::OsStrExt,
        time::{Duration, Instant},
    };
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("input.pipe");
    let name = CString::new(path.as_os_str().as_bytes()).unwrap();
    // The owned fixture is a FIFO with no writer.
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    let mut child = Command::new(env!("CARGO_BIN_EXE_jvc"))
        .args(["canonicalize", path.to_str().unwrap()])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if child.try_wait().unwrap().is_some() {
            break;
        }
        if Instant::now() >= deadline {
            child.kill().unwrap();
            child.wait().unwrap();
            panic!("CLI blocked while opening a FIFO");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output().unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("input must be a regular file"));
}

#[test]
fn definition_defaults_keep_original_bytes_through_carrier_round_trip() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let raw = json!({"word":{"language":"jbo","spelling":"broda"},"language":"en","text":[["CLI defaults fixture"]],"classification":{"kind":"gismu"},"license":{"expression":"CC0-1.0"}});
    let full = jvc_core::interpret_definition(&raw);
    let mut snapshot = Snapshot::new();
    let mut previous = vec![];
    for body in [&raw, &full] {
        let bytes = canonical_value(body).unwrap();
        let descriptor = body_descriptor(&bytes).unwrap();
        let event = sign_header(&[24; 32], Header {
            version: 1, issuer: identity_from_seed(&[24;32]), previous,
            nonce: "00".repeat(16),
            action: json!({"kind":"definition.publish","word":jvc_core::word_id(&raw["word"]).unwrap(),"language":"en","parents":[],"origin":"native"}),
            content: Some(descriptor.clone()),
        }).unwrap();
        snapshot
            .insert_envelope(&event.canonical_envelope().unwrap())
            .unwrap();
        snapshot.insert_body(&descriptor.hash, &bytes).unwrap();
        previous = vec![event.id().to_owned()];
    }
    let records = snapshot.to_jsonl().unwrap();
    fs::write(root.join("records.jsonl"), &records).unwrap();
    success(cli(
        root,
        &[
            "import",
            "records.jsonl",
            "--format",
            "jsonl",
            "--output",
            "first",
        ],
    ));
    success(cli(root, &["validate", "first"]));
    let exported = cli(root, &["export", "first", "--format", "jsonl"]);
    assert!(exported.status.success());
    assert_eq!(exported.stdout, records);
    fs::write(root.join("export.jsonl"), exported.stdout).unwrap();
    success(cli(
        root,
        &[
            "import",
            "export.jsonl",
            "--format",
            "jsonl",
            "--output",
            "second",
        ],
    ));
    let reimported = read_directory(root.join("second")).unwrap();
    assert_eq!(reimported.events().len(), 2);
    assert_eq!(reimported.to_jsonl().unwrap(), records);
}

#[test]
fn cli_streams_jsonl_above_the_old_64_mib_input_cap() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let mut snapshot = Snapshot::new();
    for index in 0..300usize {
        let body =
            canonical_value(&json!({"x": format!("{index:08}{}", "a".repeat(250_000))})).unwrap();
        let descriptor = body_descriptor(&body).unwrap();
        let event = sign_header(
            &[9; 32],
            Header {
                version: 1,
                issuer: identity_from_seed(&[9; 32]),
                previous: vec![],
                nonce: format!("{index:032x}"),
                action: json!({"kind":"identity.profile"}),
                content: Some(descriptor.clone()),
            },
        )
        .unwrap();
        snapshot
            .insert_envelope(&event.canonical_envelope().unwrap())
            .unwrap();
        snapshot.insert_body(&descriptor.hash, &body).unwrap();
    }
    let records = snapshot.to_jsonl().unwrap();
    assert!(records.len() > 64 * 1024 * 1024);
    fs::write(root.join("records.jsonl"), &records).unwrap();
    success(cli(
        root,
        &[
            "import",
            "records.jsonl",
            "--format",
            "jsonl",
            "--output",
            "full",
        ],
    ));
    assert_eq!(
        read_directory(root.join("full")).unwrap().events().len(),
        300
    );
    let exported = cli(root, &["export", "full", "--format", "jsonl"]);
    assert!(
        exported.status.success(),
        "{}",
        String::from_utf8_lossy(&exported.stderr)
    );
    assert_eq!(exported.stdout, records);
    // A configured quota still refuses the same streamed input.
    let refused = cli(
        root,
        &[
            "--input-limit",
            "67108864",
            "import",
            "records.jsonl",
            "--format",
            "jsonl",
            "--output",
            "refused",
        ],
    );
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("configured input limit"));
    assert!(!root.join("refused").exists());
}

#[test]
fn cli_rejects_a_carrier_record_above_the_per_record_bound() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (snapshot, _, _) = fixture();
    let jsonl = snapshot.to_jsonl().unwrap();
    let line = &jsonl[..jsonl.iter().position(|b| *b == b'\n').unwrap()];
    let mut record: serde_json::Value = serde_json::from_slice(line).unwrap();
    record["body"] = json!({"x": "a".repeat(300_000)});
    let mut oversized = canonical_value(&record).unwrap();
    oversized.push(b'\n');
    fs::write(root.join("oversized.jsonl"), oversized).unwrap();
    let output = cli(
        root,
        &[
            "import",
            "oversized.jsonl",
            "--format",
            "jsonl",
            "--output",
            "full",
        ],
    );
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("record_size"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!root.join("full").exists());
}

#[test]
fn cli_file_input_reports_record_newline_before_record_shape() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::write(root.join("precedence.jsonl"), b"null\nx").unwrap();
    let output = cli(
        root,
        &[
            "import",
            "precedence.jsonl",
            "--format",
            "jsonl",
            "--output",
            "full",
        ],
    );
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("record_newline"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!root.join("full").exists());
}

#[test]
fn cli_input_limit_is_rejected_without_a_file_argument() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (snapshot, _, _) = fixture();
    fs::write(root.join("records.jsonl"), snapshot.to_jsonl().unwrap()).unwrap();
    success(cli(
        root,
        &[
            "import",
            "records.jsonl",
            "--format",
            "jsonl",
            "--output",
            "full",
        ],
    ));
    let commit = "0000000000000000000000000000000000000000";
    for args in [
        vec!["--input-limit", "0", "validate", "full"],
        vec!["--input-limit", "0", "inventory", "full"],
        vec!["--input-limit", "0", "validate-git", "full", commit],
        vec!["--input-limit", "0", "validate-checkout", "full", commit],
        vec!["--input-limit", "0", "export", "full", "--format", "jsonl"],
        vec![
            "--input-limit",
            "0",
            "merge",
            "full",
            "full",
            "--output",
            "merged",
        ],
        vec!["--input-limit", "0", "--help"],
    ] {
        let output = cli(root, &args);
        assert!(!output.status.success(), "{args:?}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("--input-limit"),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert!(!root.join("merged").exists());
    // The flag stays enforced on the FILE argument of policy commands.
    fs::write(root.join("policy.json"), b"{}").unwrap();
    let refused = cli(
        root,
        &[
            "--input-limit",
            "1",
            "retain",
            "full",
            "--policy",
            "policy.json",
            "--output",
            "filtered",
        ],
    );
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("configured input limit"));
    assert!(!root.join("filtered").exists());
    let refused_merge = cli(
        root,
        &[
            "--input-limit",
            "1",
            "merge",
            "full",
            "full",
            "--output",
            "remerged",
            "--policy",
            "policy.json",
        ],
    );
    assert!(!refused_merge.status.success());
    assert!(String::from_utf8_lossy(&refused_merge.stderr).contains("configured input limit"));
    assert!(!root.join("remerged").exists());
    success(cli(
        root,
        &[
            "--input-limit",
            "100000",
            "retain",
            "full",
            "--policy",
            "policy.json",
            "--output",
            "filtered",
        ],
    ));
}

#[test]
fn cli_input_limit_after_the_command_names_the_flag() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let (snapshot, _, _) = fixture();
    fs::write(root.join("records.jsonl"), snapshot.to_jsonl().unwrap()).unwrap();
    fs::write(root.join("null.json"), b"null").unwrap();
    fs::write(root.join("policy.json"), b"{}").unwrap();
    fs::write(root.join("selection.json"), b"[]").unwrap();
    success(cli(
        root,
        &[
            "import",
            "records.jsonl",
            "--format",
            "jsonl",
            "--output",
            "full",
        ],
    ));
    for args in [
        vec!["canonicalize", "null.json", "--input-limit", "0"],
        vec!["canonicalize", "null.json", "--input-limit=0"],
        vec!["canonicalize", "--input-limit", "0", "null.json"],
        vec!["canonicalize", "--input-limit=0", "null.json"],
        vec!["validate", "full", "--input-limit", "0"],
        vec!["validate", "full", "--input-limit=0"],
        vec!["--help", "--input-limit", "0"],
        vec!["--help", "--input-limit=0"],
        vec![
            "retain",
            "full",
            "--policy",
            "policy.json",
            "--output",
            "filtered",
            "--input-limit",
            "1",
        ],
        vec![
            "retain",
            "full",
            "--policy",
            "policy.json",
            "--output",
            "filtered",
            "--input-limit=1",
        ],
        vec![
            "import",
            "records.jsonl",
            "--format",
            "jsonl",
            "--output",
            "again",
            "--selection",
            "selection.json",
            "--input-limit",
            "1",
        ],
        vec![
            "import",
            "records.jsonl",
            "--format",
            "jsonl",
            "--output",
            "again",
            "--selection",
            "selection.json",
            "--input-limit=1",
        ],
    ] {
        let output = cli(root, &args);
        assert!(!output.status.success(), "{args:?}");
        assert!(
            String::from_utf8_lossy(&output.stderr)
                .contains("--input-limit must come before the command"),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert!(!root.join("filtered").exists());
    assert!(!root.join("again").exists());
}
