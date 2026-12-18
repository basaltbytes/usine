// Build scripts receive their inputs through the environment.
#![allow(clippy::disallowed_methods)]

#[cfg(windows)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::env;
    use winresource::{VersionInfo, WindowsResource};

    println!("cargo:rerun-if-env-changed=USINE_RELEASE");
    println!("cargo:rerun-if-env-changed=USINE_WINDOWS_PUBLISHER");
    println!("cargo:rerun-if-changed=packaging/windows/AppIcon.ico");

    let version =
        env::var("USINE_RELEASE").unwrap_or_else(|_| env!("CARGO_PKG_VERSION").to_owned());
    // Windows stores four 16-bit integers. Keep the prerelease suffix in both strings.
    let mut numeric = 0u64;
    for (part, shift) in version
        .split('-')
        .next()
        .unwrap_or_default()
        .split('.')
        .zip([48, 32, 16])
    {
        numeric |= u64::from(part.parse::<u16>()?) << shift;
    }

    let mut resource = WindowsResource::new();
    resource
        .set_icon("packaging/windows/AppIcon.ico")
        .set("ProductName", "Usine")
        .set("FileDescription", "Usine Desktop")
        .set("FileVersion", &version)
        .set("ProductVersion", &version)
        .set_version_info(VersionInfo::FILEVERSION, numeric)
        .set_version_info(VersionInfo::PRODUCTVERSION, numeric);
    if let Ok(publisher) = env::var("USINE_WINDOWS_PUBLISHER")
        && !publisher.trim().is_empty()
    {
        resource.set("CompanyName", publisher.trim());
    }
    resource.compile()?;
    Ok(())
}

#[cfg(not(windows))]
fn main() {}
