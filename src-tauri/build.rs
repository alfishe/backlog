use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::SystemTime;
use std::{env, fs};

fn main() {
    build_info();
    build_bridge();
    tauri_build::build()
}

/// Commit and time of this build, for the status bar. The commit is empty without git, and
/// ends with "+" if there were changes that are not committed.
fn build_info() {
    let git = |args: &[&str]| {
        let out = Command::new("git").args(args).output().ok().filter(|out| out.status.success())?;
        Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    let mut commit = git(&["rev-parse", "--short=7", "HEAD"]).unwrap_or_default();
    if git(&["status", "--porcelain", "--untracked-files=no"]).is_some_and(|changes| !changes.is_empty()) {
        commit.push('+');
    }
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).expect("time after 1970");
    println!("cargo:rustc-env=BUILD_COMMIT={commit}");
    println!("cargo:rustc-env=BUILD_TIME={}", now.as_secs());
    // A release must never show an old commit or time: a missing file makes cargo run this
    // each time. Other builds stay quick, so there the values can be older.
    if env::var("PROFILE").as_deref() == Ok("release") {
        println!("cargo:rerun-if-changed=always");
    }
}

/// Compile the program that connects agents to the app. Packages contain it (`externalBin`),
/// and Tauri expects it at `binaries/<name>-<target>`.
fn build_bridge() {
    let dir = Path::new("agent/bridge");
    println!("cargo:rerun-if-changed={}", dir.display());
    let target = env::var("TARGET").expect("set by cargo");
    let out = PathBuf::from(env::var("OUT_DIR").expect("set by cargo"));
    let exe = if target.contains("windows") { ".exe" } else { "" };
    let program = out.join(format!("personal-backlog-mcp{exe}"));
    let modified = |path: &Path| fs::metadata(path).and_then(|m| m.modified()).ok();
    let sources = ["main.cpp", "net.cpp"].map(|f| fs::canonicalize(dir.join(f)).expect("bridge source"));

    let mut targets = vec![target.as_str()];
    let mut compiler = if target.contains("apple") {
        // One file for both kinds of Mac. The universal package wants it under a name of its own.
        targets.push("universal-apple-darwin");
        let mut c = Command::new("c++");
        c.args(["-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=13.3", "-std=c++20", "-O2"]);
        c
    } else {
        cc::Build::new().cpp(true).std("c++20").opt_level(2).static_crt(true).cargo_metadata(false).get_compiler().to_command()
    };
    compiler.current_dir(&out);
    if target.contains("msvc") {
        // Not the \\?\ form of the path: the compiler does not understand it.
        compiler.args(sources.iter().map(|s| s.to_string_lossy().trim_start_matches(r"\\?\").to_string()));
        compiler.args(["/EHsc", "/utf-8", "/D_CRT_SECURE_NO_WARNINGS"]).arg(format!("/Fe:{}", program.display())).arg("ws2_32.lib");
    } else {
        compiler.args(&sources).arg("-o").arg(&program);
        if target.contains("linux") {
            compiler.args(["-static-libstdc++", "-static-libgcc", "-pthread"]);
        }
    }
    let built = modified(&program);
    let newest = fs::read_dir(dir).expect("bridge").flatten().filter_map(|f| modified(&f.path())).max();
    if built.is_none() || built < newest {
        assert!(compiler.status().expect("a C++ compiler").success(), "the agent bridge did not compile");
    }

    fs::create_dir_all("binaries").expect("binaries");
    for name in targets {
        let to = format!("binaries/personal-backlog-mcp-{name}{exe}");
        // Writing the same file again would make cargo build once more.
        if fs::read(&to).ok() != fs::read(&program).ok() {
            fs::copy(&program, to).expect("copy the bridge");
        }
    }
}
