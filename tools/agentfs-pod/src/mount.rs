//! Userspace NFS mount for the Pod filesystem.
//!
//! Reuses the pinned upstream `nfsserve` userspace NFS server and `AgentNFS`
//! adapter (`agentfs::nfsserve`, `agentfs::nfs`). It does **not** require a
//! system `nfsd`; only the final `mount_nfs`/`mount` syscall needs mount
//! privilege. We mount with `noac,actimeo=0` so the kernel NFS client does not
//! mask external Pod modifications (upstream's default NFS options cache
//! attributes and would violate the Pod cache-invalidation requirement).

use agentfs::nfs::AgentNFS;
use agentfs::nfsserve::tcp::{NFSTcp, NFSTcpListener};
use agentfs_sdk::FileSystem;
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Mutex};

const DEFAULT_NFS_PORT: u32 = 11111;

pub struct NfsMountHandle {
    pub port: u32,
    pub mount_events: mpsc::Receiver<bool>,
    pub server_task: tokio::task::JoinHandle<()>,
}

pub fn find_available_port(start: u32) -> Result<u32> {
    for port in start..start + 100 {
        if std::net::TcpListener::bind(format!("127.0.0.1:{port}")).is_ok() {
            return Ok(port);
        }
    }
    anyhow::bail!("no free localhost port in {start}..{}", start + 100)
}

/// macOS `mount_nfs` options:
/// - `soft,intr`: allow blocked syscalls to be interrupted by signals instead
///   of wedging forever in uninterruptible kernel wait.
/// - `timeo=20,retrans=2,deadtimeout=15`: fail fast and let the kernel clean up
///   an unresponsive mount if the userspace server dies unexpectedly.
/// - `noac,actimeo=0`: disable kernel attribute/data caching so external Pod
///   updates are immediately visible.
/// - `locallocks,nobrowse`: avoid NLM/rpc.lockd dependencies and Finder crawls.
pub fn macos_mount_options(port: u32) -> String {
    format!(
        "locallocks,vers=3,tcp,port={port},mountport={port},soft,intr,timeo=20,retrans=2,deadtimeout=15,noac,actimeo=0,nobrowse"
    )
}

/// Start the userspace NFS server and mount it. Returns a handle keeping the
/// server task and mount/unmount event channel alive.
pub async fn mount_nfs(
    fs: Arc<Mutex<dyn FileSystem + Send>>,
    mountpoint: &Path,
) -> Result<NfsMountHandle> {
    if !mountpoint.exists() {
        anyhow::bail!("mountpoint does not exist: {}", mountpoint.display());
    }
    let nfs = AgentNFS::new(fs);
    let port = find_available_port(DEFAULT_NFS_PORT)?;
    let mut listener = NFSTcpListener::bind(&format!("127.0.0.1:{port}"), nfs)
        .await
        .context("failed to bind the userspace NFS server")?;
    let (mount_tx, mount_rx) = mpsc::channel::<bool>(8);
    listener.set_mount_listener(mount_tx);
    let server_task = tokio::spawn(async move {
        if let Err(error) = listener.handle_forever().await {
            eprintln!("agentfs-pod: NFS server error: {error}");
        }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let mp = mountpoint.to_path_buf();
    let mount_result = tokio::task::spawn_blocking(move || mount_syscall(port, &mp))
        .await
        .context("mount task panicked")?;
    if let Err(error) = mount_result {
        server_task.abort();
        return Err(error);
    }
    Ok(NfsMountHandle { port, mount_events: mount_rx, server_task })
}

#[allow(dead_code)]
pub fn wait_for_mount(mountpoint: &Path, timeout: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if is_mounted_in_kernel(mountpoint) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    false
}

/// Normalize candidate mountpoint strings without ever calling `stat()` on the
/// mountpoint itself (which could block if the mount is unresponsive or generate
/// unnecessary NFS `GETATTR` RPCs).
fn candidate_mount_paths(path: &Path) -> Vec<String> {
    fn push_norm(candidates: &mut Vec<String>, raw: String) {
        let trimmed = raw.trim_end_matches('/');
        let norm = if trimmed.is_empty() { "/".to_string() } else { trimmed.to_string() };
        if !candidates.contains(&norm) {
            candidates.push(norm);
        }
    }

    let mut candidates = Vec::new();
    push_norm(&mut candidates, path.to_string_lossy().into_owned());
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(canon_parent) = std::fs::canonicalize(parent) {
            push_norm(&mut candidates, canon_parent.join(name).to_string_lossy().into_owned());
        }
    }
    let existing = candidates.clone();
    for entry in existing {
        if entry.starts_with("/tmp/") || entry.starts_with("/var/") || entry.starts_with("/etc/") {
            push_norm(&mut candidates, format!("/private{entry}"));
        } else if let Some(stripped) = entry.strip_prefix("/private") {
            if stripped.starts_with('/') {
                push_norm(&mut candidates, stripped.to_string());
            }
        }
    }
    candidates
}

/// Non-blocking check against the kernel mount table. Never issues VFS `stat()`
/// on `path` itself, so it never sends NFS `GETATTR` RPCs and never deadlocks
/// on a stalled mount.
#[cfg(target_os = "macos")]
pub fn is_mounted_in_kernel(path: &Path) -> bool {
    use std::ffi::CStr;
    let candidates = candidate_mount_paths(path);
    unsafe {
        let count = libc::getfsstat(std::ptr::null_mut(), 0, libc::MNT_NOWAIT);
        if count <= 0 {
            return false;
        }
        let capacity = (count as usize) + 8;
        let mut entries: Vec<libc::statfs> = vec![std::mem::zeroed(); capacity];
        let bufsize = (capacity * std::mem::size_of::<libc::statfs>()) as libc::c_int;
        let actual = libc::getfsstat(entries.as_mut_ptr(), bufsize, libc::MNT_NOWAIT);
        if actual <= 0 {
            return false;
        }
        for entry in &entries[..(actual as usize).min(capacity)] {
            let mnt_on = CStr::from_ptr(entry.f_mntonname.as_ptr())
                .to_string_lossy();
            let trimmed = mnt_on.trim_end_matches('/');
            let norm = if trimmed.is_empty() { "/" } else { trimmed };
            if candidates.iter().any(|candidate| candidate == norm) {
                return true;
            }
        }
        false
    }
}

#[cfg(target_os = "linux")]
pub fn is_mounted_in_kernel(path: &Path) -> bool {
    let candidates = candidate_mount_paths(path);
    let Ok(content) = std::fs::read_to_string("/proc/self/mountinfo") else {
        return false;
    };
    for line in content.lines() {
        let mut fields = line.split_whitespace();
        let Some(mount_target) = fields.nth(4) else {
            continue;
        };
        let unescaped = mount_target
            .replace("\\040", " ")
            .replace("\\011", "\t")
            .replace("\\012", "\n")
            .replace("\\134", "\\");
        let trimmed = unescaped.trim_end_matches('/');
        let norm = if trimmed.is_empty() { "/" } else { trimmed };
        if candidates.iter().any(|candidate| candidate == norm) {
            return true;
        }
    }
    false
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn is_mounted_in_kernel(path: &Path) -> bool {
    is_mountpoint_via_dev(path)
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn is_mountpoint_via_dev(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    let Some(parent) = path.parent() else {
        return false;
    };
    if parent.as_os_str().is_empty() {
        return false;
    }
    match std::fs::metadata(parent) {
        Ok(parent_meta) => meta.dev() != parent_meta.dev(),
        Err(_) => false,
    }
}

#[cfg(not(unix))]
fn is_mountpoint_via_dev(_path: &Path) -> bool {
    false
}

pub fn is_mountpoint(path: &Path) -> bool {
    is_mounted_in_kernel(path)
}

#[cfg(target_os = "macos")]
fn mount_syscall(port: u32, mountpoint: &Path) -> Result<()> {
    let options = macos_mount_options(port);
    let output = Command::new("/sbin/mount_nfs")
        .args(["-o", &options, "127.0.0.1:/", &mountpoint.to_string_lossy()])
        .output()
        .context("failed to execute /sbin/mount_nfs")?;
    if !output.status.success() {
        anyhow::bail!(
            "mount_nfs failed (mount privilege is required; userspace nfsd is NOT needed): {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn mount_syscall(port: u32, mountpoint: &Path) -> Result<()> {
    let options = format!(
        "vers=3,tcp,port={port},mountport={port},nolock,soft,intr,timeo=20,retrans=2,noac,actimeo=0"
    );
    let output = Command::new("mount")
        .args(["-t", "nfs", "-o", &options, "127.0.0.1:/", &mountpoint.to_string_lossy()])
        .output()
        .context("failed to execute mount")?;
    if !output.status.success() {
        anyhow::bail!(
            "mount -t nfs failed (mount privilege is required; userspace nfsd is NOT needed): {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn mount_syscall(_port: u32, _mountpoint: &Path) -> Result<()> {
    anyhow::bail!("NFS mount is only implemented for macOS and Linux")
}

pub fn unmount(mountpoint: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    let mut command = Command::new("/sbin/umount");
    #[cfg(target_os = "linux")]
    let mut command = Command::new("umount");
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let mut command = Command::new("umount");

    let output = command.arg(mountpoint).output().context("failed to execute umount")?;
    if output.status.success() {
        return Ok(());
    }
    // Force/lazy fallback.
    #[cfg(target_os = "macos")]
    let mut force = Command::new("/sbin/umount");
    #[cfg(not(target_os = "macos"))]
    let mut force = Command::new("umount");
    #[cfg(target_os = "linux")]
    force.arg("-l");
    #[cfg(target_os = "macos")]
    force.arg("-f");
    let forced = force.arg(mountpoint).output();
    if matches!(forced, Ok(result) if result.status.success()) {
        return Ok(());
    }
    anyhow::bail!("umount failed: {}", String::from_utf8_lossy(&output.stderr).trim())
}

/// Unmount `mountpoint` if and only if the kernel still reports it as mounted,
/// then wait briefly for the mount table entry to disappear.
pub fn unmount_if_mounted(mountpoint: &Path) -> Result<()> {
    if !is_mounted_in_kernel(mountpoint) {
        return Ok(());
    }
    unmount(mountpoint)?;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(3) {
        if !is_mounted_in_kernel(mountpoint) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

/// Linux FUSE backend: reuses the pinned upstream `agentfs::fuse::mount`
/// (no fuser/sandbox dependency added). `auto_unmount=false` keeps it working
/// without fusermount3 on a minimal container.
#[cfg(target_os = "linux")]
pub fn mount_fuse(fs: Arc<dyn agentfs_sdk::FileSystem>, mountpoint: &Path) -> Result<()> {
    use agentfs::fuse::FuseMountOptions;
    let opts = FuseMountOptions {
        mountpoint: mountpoint.to_path_buf(),
        auto_unmount: false,
        allow_root: false,
        allow_other: false,
        fsname: "agentfs-pod".to_string(),
        uid: None,
        gid: None,
    };
    agentfs::fuse::mount(fs, opts, agentfs::get_runtime())
}

#[cfg(target_os = "linux")]
pub fn fuse_available() -> bool {
    Path::new("/dev/fuse").exists()
}

#[cfg(not(target_os = "linux"))]
pub fn mount_fuse(_fs: Arc<dyn agentfs_sdk::FileSystem>, _mountpoint: &Path) -> Result<()> {
    anyhow::bail!("FUSE is only supported on Linux")
}

pub fn canonical_mountpoint(mountpoint: &Path) -> Result<PathBuf> {
    if !mountpoint.exists() {
        anyhow::bail!("mountpoint does not exist: {}", mountpoint.display());
    }
    Ok(std::fs::canonicalize(mountpoint)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_mount_options_include_interruptible_and_deadtimeout_guards() {
        let opts = macos_mount_options(11123);
        for required in [
            "locallocks",
            "vers=3",
            "tcp",
            "port=11123",
            "mountport=11123",
            "soft",
            "intr",
            "timeo=20",
            "deadtimeout=15",
            "noac",
            "actimeo=0",
            "nobrowse",
        ] {
            assert!(
                opts.split(',').any(|token| token == required),
                "missing option {required} in {opts}"
            );
        }
    }

    #[test]
    fn kernel_mount_table_check_distinguishes_root_and_ordinary_directory() {
        assert!(is_mounted_in_kernel(Path::new("/")));
        let non_mount = std::env::temp_dir().join(format!(
            "agentfs-pod-not-mounted-{}",
            std::process::id()
        ));
        assert!(!is_mounted_in_kernel(&non_mount));
    }

    #[test]
    fn unmount_if_mounted_is_noop_for_unmounted_path() {
        let non_mount = std::env::temp_dir().join(format!(
            "agentfs-pod-unmount-noop-{}",
            std::process::id()
        ));
        assert!(unmount_if_mounted(&non_mount).is_ok());
    }
}
