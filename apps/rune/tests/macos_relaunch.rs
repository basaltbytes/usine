//! Runs the real update helper on macOS, against throwaway bundles in a temporary folder.
#![cfg(target_os = "macos")]

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use tempfile::TempDir;

const BUNDLE_ID: &str = "dev.usine.desktop-relaunch-test";
const EXECUTABLE: &str = "relaunch-test";
const LSREGISTER: &str = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

/// An app with a window, which quits on `SIGTERM` as it does on **Quit**.
const APP_SOURCE: &str = r#"
#import <Cocoa/Cocoa.h>
#include <signal.h>

int main(void) {
  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyRegular];
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 200, 100)
                                                   styleMask:NSWindowStyleMaskTitled
                                                     backing:NSBackingStoreBuffered
                                                       defer:NO];
    [window makeKeyAndOrderFront:nil];
    signal(SIGTERM, SIG_IGN);
    dispatch_source_t quit =
        dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(quit, ^{ [app terminate:nil]; });
    dispatch_resume(quit);
    [app run];
  }
  return 0;
}
"#;

fn run(command: &mut Command) -> Output {
    let output = command
        .output()
        .unwrap_or_else(|err| panic!("{command:?}: {err}"));
    assert!(
        output.status.success(),
        "{command:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn create_bundle(executable: &Path, bundle: &Path, version: u32) -> io::Result<()> {
    let contents = bundle.join("Contents");
    fs::create_dir_all(contents.join("MacOS"))?;
    fs::copy(executable, contents.join("MacOS").join(EXECUTABLE))?;
    let plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>{EXECUTABLE}</string>
  <key>CFBundleIdentifier</key>
  <string>{BUNDLE_ID}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>{version}</string>
</dict>
</plist>"#
    );
    fs::write(contents.join("Info.plist"), plist)?;
    run(Command::new("/usr/bin/codesign")
        .args(["--force", "--sign", "-"])
        .arg(bundle));
    Ok(())
}

/// The installed app. It ends, and LaunchServices forgets it, when this is dropped.
struct InstalledApp(PathBuf);

impl InstalledApp {
    fn pids(&self) -> Vec<u32> {
        let executable = self.0.join("Contents/MacOS").join(EXECUTABLE);
        let output = run(Command::new("/bin/ps").args(["-x", "-ww", "-o", "pid=", "-o", "comm="]));
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| line.trim().split_once(' '))
            .filter(|(_, path)| Path::new(path.trim_start()) == executable)
            .filter_map(|(pid, _)| pid.parse().ok())
            .collect()
    }

    fn wait_for_pid(&self) -> u32 {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            if let [pid] = self.pids()[..] {
                return pid;
            }
            assert!(Instant::now() < deadline, "the first app doesn't run");
            thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for InstalledApp {
    fn drop(&mut self) {
        for pid in self.pids() {
            Command::new("/bin/kill")
                .args(["-9", &pid.to_string()])
                .status()
                .ok();
        }
        Command::new(LSREGISTER)
            .arg("-u")
            .arg(&self.0)
            .status()
            .ok();
    }
}

/// Catches an update that installs the new version and leaves the user without a running app.
#[test]
fn an_update_starts_the_new_app_ten_times_in_a_row() {
    let tmp = TempDir::new().expect("temp dir");
    let root = fs::canonicalize(tmp.path()).expect("resolve the temp dir");
    let source = root.join("app.m");
    let executable = root.join(EXECUTABLE);
    fs::write(&source, APP_SOURCE).expect("write the source of the app");
    run(Command::new("/usr/bin/xcrun")
        .args(["clang", "-fobjc-arc", "-framework", "Cocoa", "-o"])
        .arg(&executable)
        .arg(&source));

    let apps = root.join("Applications");
    let app = InstalledApp(apps.join("Relaunch Test.app"));
    create_bundle(&executable, &app.0, 0).expect("create the first bundle");
    run(Command::new("/usr/bin/open").arg("-a").arg(&app.0));
    let mut running = app.wait_for_pid();

    for version in 1..=10 {
        let staging = apps.join(format!(".usine-update-{version}"));
        let staged = staging.join("Relaunch Test.app");
        create_bundle(&executable, &staged, version).expect("create the staged bundle");

        let helper = Command::new(env!("CARGO_BIN_EXE_usine-rune"))
            .env("HOME", &root)
            .args(["--apply-update", "--relaunch", "--pid"])
            .arg(running.to_string())
            .arg("--installed")
            .arg(&app.0)
            .arg("--staged")
            .arg(&staged)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("start the helper");
        run(Command::new("/bin/kill").arg(running.to_string()));
        let helper = helper.wait_with_output().expect("wait for the helper");

        assert!(
            helper.status.success(),
            "{}",
            String::from_utf8_lossy(&helper.stderr)
        );
        let pids = app.pids();
        assert!(pids.len() == 1 && pids[0] != running, "{running}, {pids:?}");
        running = pids[0];
        let plist = fs::read_to_string(app.0.join("Contents/Info.plist")).expect("read the plist");
        assert!(plist.contains(&format!("<string>{version}</string>")));
        assert_eq!(
            fs::read_dir(&apps).expect("list the apps").count(),
            1,
            "a staging folder or a backup stays"
        );
    }

    // Tells how many attempts each update took.
    let log = fs::read_to_string(root.join("Library/Caches/usine-rune/updates/apply.log"))
        .expect("read the log of the helper");
    println!("{log}");
}
