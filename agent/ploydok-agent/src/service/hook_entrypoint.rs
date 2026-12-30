// SPDX-License-Identifier: AGPL-3.0-only

//! Entrypoint of deploy hook containers.
//!
//! A hook is sent as the container command. An image entrypoint that prepares
//! the environment and then runs its arguments (`exec "$@"`) must stay in
//! front of it. An entrypoint that is the application itself would start the
//! application instead of the hook, so it is replaced.

use tonic::Status;

/// Runs inside the hook container: `sh -c SCRIPT sh <count> <entrypoint...> <command...>`.
/// Shell builtins only, because the image may ship nothing else. The entrypoint
/// is kept when one of its words is a script that runs its arguments, or when
/// it ends with `--` (`tini --`).
const SCRIPT: &str = r#"count=$1; shift
index=0; keep=; last=
for word do
  index=$((index + 1))
  [ "$index" -le "$count" ] || break
  last=$word
  file=$word
  [ -f "$file" ] || file=$(command -v "$word" 2>/dev/null) || continue
  [ -f "$file" ] && [ -r "$file" ] || continue
  first=
  IFS= read -r first <"$file" 2>/dev/null || :
  case $first in '#!'*) ;; *) continue ;; esac
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line#"${line%%[![:space:]]*}"}
    case $line in
      '#'*) ;;
      '"$@"'*|'exec '*'"$@"'*|*[\;\&\ ]'exec '*'"$@"'*|'exec '*'"${@}"'*) keep=1; break ;;
    esac
  done <"$file"
  [ -z "$keep" ] || break
done
[ "$last" != -- ] || keep=1
[ -n "$keep" ] || shift "$count"
exec "$@""#;

fn wrap(entrypoint: Vec<String>) -> Option<Vec<String>> {
    if entrypoint.is_empty() {
        return None;
    }
    let mut wrapped = ["sh", "-c", SCRIPT, "sh"].map(String::from).to_vec();
    wrapped.push(entrypoint.len().to_string());
    wrapped.extend(entrypoint);
    Some(wrapped)
}

/// Entrypoint override for a hook running in `image`, if it needs one.
pub(super) async fn resolve(
    docker: &bollard::Docker,
    image: &str,
) -> Result<Option<Vec<String>>, Status> {
    let image = docker
        .inspect_image(image)
        .await
        .map_err(|e| super::bollard_err("hook inspect_image", e))?;
    Ok(wrap(
        image
            .config
            .and_then(|config| config.entrypoint)
            .unwrap_or_default(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt, process::Command};

    fn run(entrypoint: &[&str]) -> String {
        let argv = wrap(entrypoint.iter().map(|s| s.to_string()).collect()).unwrap();
        let output = Command::new(&argv[0])
            .args(&argv[1..])
            .args(["sh", "-c", "echo hook:$READY:$1", "sh", "a b"])
            .output()
            .unwrap();
        String::from_utf8(output.stdout).unwrap()
    }

    #[test]
    fn initialization_runs_before_the_hook_and_applications_are_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let script = |name: &str, body: &str| {
            let path = dir.path().join(name);
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path.to_str().unwrap().to_string()
        };
        let init = script(
            "init.sh",
            "#!/bin/sh\nset -e\nexport READY=yes\nexec \"$@\"\n",
        );
        let guarded = script(
            "guarded.sh",
            "#!/bin/sh\nexport READY=yes\n[ -n \"$1\" ] && exec env \"$@\"",
        );
        let launcher = script(
            "launcher.sh",
            "#!/bin/sh\nexport READY=yes\nshift\ncommand \"$@\"\n",
        );
        let server = script("server.sh", "#!/bin/sh\n# exec \"$@\"\necho application\n");

        assert_eq!(run(&[&init]), "hook:yes:a b\n");
        assert_eq!(run(&["sh", &init]), "hook:yes:a b\n");
        assert_eq!(run(&[&guarded]), "hook:yes:a b\n");
        assert_eq!(run(&[&launcher, "--"]), "hook:yes:a b\n");
        assert_eq!(run(&[&server]), "hook::a b\n");
        assert_eq!(run(&["echo", "application"]), "hook::a b\n");
        assert_eq!(run(&["sh", "-c", "echo application"]), "hook::a b\n");
        assert_eq!(run(&["/missing/binary"]), "hook::a b\n");
    }

    #[test]
    fn an_image_without_entrypoint_is_left_alone() {
        assert!(wrap(Vec::new()).is_none());
    }
}
