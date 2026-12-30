// SPDX-License-Identifier: AGPL-3.0-only

//! Directory listing for the container file browser.
//!
//! Alpine images ship BusyBox, whose `find` has no `-printf`. `find -exec` and
//! `stat -c` with raw values behave the same in BusyBox and GNU coreutils.

use ploydok_proto::agent::FileEntry;

const FILE_TYPE_MASK: u32 = 0o170000;
const DIRECTORY: u32 = 0o040000;
const SYMLINK: u32 = 0o120000;

/// Lists the immediate children of `path`. No shell is invoked, so the path
/// cannot be interpreted as a script. `-P` reports symlinks without following.
pub(super) fn list_command(path: &str) -> Vec<&str> {
    vec![
        "find",
        "-P",
        path,
        "-mindepth",
        "1",
        "-maxdepth",
        "1",
        "-exec",
        "stat",
        "-c",
        // Raw mode (hex), size, mtime, owner, full path.
        "%f\t%s\t%Y\t%u:%g\t%n",
        "{}",
        "+",
    ]
}

/// Parses the output of [`list_command`], ignoring malformed lines.
pub(super) fn parse_entries(path: &str, stdout: &[u8]) -> Vec<FileEntry> {
    String::from_utf8_lossy(stdout)
        .lines()
        .filter_map(|line| parse_entry(path, line))
        .collect()
}

fn parse_entry(path: &str, line: &str) -> Option<FileEntry> {
    let mut parts = line.splitn(5, '\t');
    let mode = u32::from_str_radix(parts.next()?, 16).ok()?;
    let size = parts.next()?.parse().ok()?;
    let mtime = parts.next()?.parse().ok()?;
    let owner = parts.next()?;
    let name = parts.next()?.rsplit('/').next()?;
    if name.is_empty() {
        return None;
    }
    let file_type = mode & FILE_TYPE_MASK;
    Some(FileEntry {
        name: name.to_string(),
        path: format!("{}/{name}", path.trim_end_matches('/')),
        is_dir: file_type == DIRECTORY,
        is_symlink: file_type == SYMLINK,
        size,
        mode: format!("{:o}", mode & 0o7777),
        mtime,
        owner: owner.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_directories_files_and_symlinks() {
        let out = b"41ed\t4096\t1739487851\t0:0\t/etc/opt\n\
            81a4\t547\t1735974288\t0:0\t/etc/my profile\n\
            a1ff\t21\t1739487851\t0:0\t/etc/os-release\n";
        let entries = parse_entries("/etc", out);

        assert_eq!(entries.len(), 3);
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].mode, "755");
        assert_eq!(entries[1].name, "my profile");
        assert_eq!(entries[1].path, "/etc/my profile");
        assert_eq!(entries[1].size, 547);
        assert!(!entries[1].is_dir && !entries[1].is_symlink);
        assert!(entries[2].is_symlink && !entries[2].is_dir);
    }

    #[test]
    fn builds_root_paths_and_keeps_the_sticky_bit() {
        let entries = parse_entries("/", b"43ff\t4096\t1\t0:0\t/tmp\n");
        assert_eq!(entries[0].path, "/tmp");
        assert_eq!(entries[0].mode, "1777");
    }

    #[test]
    fn ignores_a_line_cut_by_the_output_cap() {
        assert!(parse_entries("/etc", b"81a4\t547\t17359").is_empty());
    }
}
