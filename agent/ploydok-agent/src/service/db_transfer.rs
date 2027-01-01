// SPDX-License-Identifier: AGPL-3.0-only

//! Dump and restore of managed databases through `docker exec`.
//!
//! Credentials come from the database container itself: its environment, or
//! its command line for Redis. They never reach the argv of a process, a log
//! line or an error. Encryption runs in the agent because the official
//! database images do not ship `age`.

use std::process::Stdio;

use anyhow::{anyhow, bail, ensure, Result};
use bollard::container::LogOutput;
use bollard::exec::{CreateExecOptions, StartExecOptions, StartExecResults};
use bollard::query_parameters::RestartContainerOptions;
use bollard::Docker;
use futures::{Stream, StreamExt};
use ploydok_proto::agent::{restore_chunk, DumpChunk, RestoreChunk};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio::time::Duration;
use tonic::Status;

const DUMP_CHUNK_SIZE: usize = 4 * 1024 * 1024;

const POSTGRES_DUMP: &str = r#"exec pg_dump -w --clean --if-exists -U "${POSTGRES_USER:-ploydok}" -d "${POSTGRES_DB:-app}""#;
const POSTGRES_RESTORE: &str = r#"exec psql -X -q -w -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-ploydok}" -d "${POSTGRES_DB:-app}""#;

// The password reaches the tools through a here-document on descriptor 3.
const MONGO_DUMP: &str = r#"exec mongodump --quiet --archive -u "$MONGO_INITDB_ROOT_USERNAME" --authenticationDatabase admin --config /dev/fd/3 3<<EOF
password: "$MONGO_INITDB_ROOT_PASSWORD"
EOF"#;
// Accounts stay those of the running server, as they do for PostgreSQL.
const MONGO_RESTORE: &str = r#"exec mongorestore --quiet --archive --drop --stopOnError --nsExclude 'admin.*' -u "$MONGO_INITDB_ROOT_USERNAME" --authenticationDatabase admin --config /dev/fd/3 3<<EOF
password: "$MONGO_INITDB_ROOT_PASSWORD"
EOF"#;

/// Receive and check the snapshot next to the live one, without touching it.
const REDIS_RECEIVE: &str = r#"set -eu
umask 077
[ "$(redis-cli --raw CONFIG GET appendonly | sed -n 2p)" = no ] || exit 10
incoming="$(redis-cli --raw CONFIG GET dir | sed -n 2p)/.ploydok-restore.rdb"
trap 'rm -f "$incoming"' EXIT
cat >"$incoming"
redis-check-rdb "$incoming" >/dev/null
trap - EXIT"#;

/// Swap the snapshot in. Saving is off until the restart that follows, so the
/// server cannot overwrite the restored file with its current data.
const REDIS_SWAP: &str = r#"set -eu
dir=$(redis-cli --raw CONFIG GET dir | sed -n 2p)
target="$dir/$(redis-cli --raw CONFIG GET dbfilename | sed -n 2p)"
save=$(redis-cli --raw CONFIG GET save | sed -n 2p)
trap 'redis-cli CONFIG SET save "$save" >/dev/null; rm -f "$dir/.ploydok-restore.rdb"' EXIT
[ "$(redis-cli CONFIG SET save "")" = OK ]
tries=0
while redis-cli INFO persistence | grep -q '^rdb_bgsave_in_progress:1'; do
  tries=$((tries + 1)); [ "$tries" -lt 300 ] || exit 11
  sleep 1
done
chown redis:redis "$dir/.ploydok-restore.rdb"
mv "$dir/.ploydok-restore.rdb" "$target"
trap - EXIT"#;

const REDIS_WAIT: &str = r#"tries=0
until [ "$(redis-cli PING 2>/dev/null)" = PONG ]; do
  tries=$((tries + 1)); [ "$tries" -lt 300 ] || exit 12
  sleep 1
done"#;

/// Credentials come from the container environment into a mode-0600 option
/// file. `mysqldump -p…` would put the password on argv, visible in `ps`.
const MYSQL_DUMP: &str = r#"set -eu
umask 077
cnf="$(mktemp /tmp/ploydok-mysql.XXXXXX)"
trap 'rm -f "$cnf"' EXIT
pass="${MYSQL_ROOT_PASSWORD:-}"
[ -n "$pass" ]
db="${MYSQL_DATABASE:-app}"
esc="$(printf '%s' "$pass" | sed 's/\\/\\\\/g; s/"/\\"/g')"
printf '[client]\nuser=root\npassword="%s"\n' "$esc" >"$cnf"
mysqldump --defaults-extra-file="$cnf" --single-transaction --routines --triggers "$db""#;

const MYSQL_RESTORE: &str = r#"set -eu
umask 077
cnf="$(mktemp /tmp/ploydok-mysql.XXXXXX)"
trap 'rm -f "$cnf"' EXIT
pass="${MYSQL_ROOT_PASSWORD:-}"
[ -n "$pass" ]
db="${MYSQL_DATABASE:-app}"
esc="$(printf '%s' "$pass" | sed 's/\\/\\\\/g; s/"/\\"/g')"
printf '[client]\nuser=root\npassword="%s"\n' "$esc" >"$cnf"
mysql --defaults-extra-file="$cnf" --binary-mode "$db""#;

const MARIADB_DUMP: &str = r#"set -eu
umask 077
cnf="$(mktemp /tmp/ploydok-mysql.XXXXXX)"
trap 'rm -f "$cnf"' EXIT
pass="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"
[ -n "$pass" ]
db="${MARIADB_DATABASE:-${MYSQL_DATABASE:-app}}"
esc="$(printf '%s' "$pass" | sed 's/\\/\\\\/g; s/"/\\"/g')"
printf '[client]\nuser=root\npassword="%s"\n' "$esc" >"$cnf"
mariadb-dump --defaults-extra-file="$cnf" --single-transaction --routines --triggers "$db""#;

const MARIADB_RESTORE: &str = r#"set -eu
umask 077
cnf="$(mktemp /tmp/ploydok-mysql.XXXXXX)"
trap 'rm -f "$cnf"' EXIT
pass="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"
[ -n "$pass" ]
db="${MARIADB_DATABASE:-${MYSQL_DATABASE:-app}}"
esc="$(printf '%s' "$pass" | sed 's/\\/\\\\/g; s/"/\\"/g')"
printf '[client]\nuser=root\npassword="%s"\n' "$esc" >"$cnf"
mariadb --defaults-extra-file="$cnf" --binary-mode "$db""#;

/// The identity is the first line of stdin. `read` and `printf` are shell
/// builtins: the key is never on disk nor in the argv of a process.
const AGE_DECRYPT: &str = r#"IFS= read -r identity
exec 4<&0
printf '%s\n' "$identity" | age -d -i /dev/fd/3 3<&0 <&4"#;

fn sh(script: &'static str) -> Vec<&'static str> {
    vec!["sh", "-c", script]
}

pub(super) fn supports_transfer(kind: &str) -> bool {
    matches!(kind, "postgres" | "redis" | "mongo" | "mysql" | "mariadb")
}

fn dump_cmd(kind: &str) -> Result<Vec<&'static str>> {
    Ok(match kind {
        "postgres" => sh(POSTGRES_DUMP),
        "redis" => vec!["redis-cli", "--rdb", "-"],
        "mongo" => sh(MONGO_DUMP),
        "mysql" => sh(MYSQL_DUMP),
        "mariadb" => sh(MARIADB_DUMP),
        _ => bail!("unsupported dump kind"),
    })
}

fn restore_cmd(kind: &str) -> Result<Vec<&'static str>> {
    Ok(match kind {
        "postgres" => sh(POSTGRES_RESTORE),
        "redis" => sh(REDIS_RECEIVE),
        "mongo" => sh(MONGO_RESTORE),
        "mysql" => sh(MYSQL_RESTORE),
        "mariadb" => sh(MARIADB_RESTORE),
        _ => bail!("unsupported restore kind"),
    })
}

/// Managed Redis receives its password as `--requirepass <password>`.
fn redis_auth(cmd: &[String]) -> Option<String> {
    let flag = cmd.iter().position(|arg| arg == "--requirepass")?;
    Some(format!("REDISCLI_AUTH={}", cmd.get(flag + 1)?))
}

async fn exec_env(docker: &Docker, container_id: &str, kind: &str) -> Result<Option<Vec<String>>> {
    if kind != "redis" {
        return Ok(None);
    }
    let container = docker
        .inspect_container(container_id, None)
        .await
        .map_err(|_| anyhow!("database container inspection failed"))?;
    let cmd = container.config.and_then(|c| c.cmd).unwrap_or_default();
    Ok(redis_auth(&cmd).map(|auth| vec![auth]))
}

fn check_exec_exit(what: &str, running: Option<bool>, code: Option<i64>) -> Result<()> {
    ensure!(running == Some(false), "{what} exit not confirmed");
    match code {
        Some(0) => Ok(()),
        Some(10) if what == "redis restore" => {
            bail!("redis restore requires a reachable server without append-only persistence")
        }
        Some(code) => bail!("{what} command exited with code {code}"),
        None => bail!("{what} exit code missing"),
    }
}

/// Output can end just before Docker records the exit: wait for the record.
async fn confirm_exec_exit(docker: &Docker, exec_id: &str, what: &str) -> Result<()> {
    let mut tries = 0;
    loop {
        let state = docker
            .inspect_exec(exec_id)
            .await
            .map_err(|_| anyhow!("{what} exec inspection failed"))?;
        if state.running == Some(true) && tries < 50 {
            tries += 1;
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        }
        return check_exec_exit(what, state.running, state.exit_code);
    }
}

type ExecOutput =
    std::pin::Pin<Box<dyn Stream<Item = Result<LogOutput, bollard::errors::Error>> + Send>>;
type ExecInput = std::pin::Pin<Box<dyn AsyncWrite + Send>>;

async fn start_exec(
    docker: &Docker,
    container_id: &str,
    cmd: Vec<&str>,
    env: Option<Vec<String>>,
    stdin: bool,
    what: &str,
) -> Result<(String, ExecInput, ExecOutput)> {
    let exec = docker
        .create_exec(
            container_id,
            CreateExecOptions {
                attach_stdin: Some(stdin),
                attach_stdout: Some(true),
                // Diagnostics may quote stored data: the exit code decides.
                attach_stderr: Some(false),
                env,
                cmd: Some(cmd.into_iter().map(String::from).collect()),
                ..Default::default()
            },
        )
        .await
        .map_err(|_| anyhow!("{what} exec creation failed"))?;
    match docker
        .start_exec(&exec.id, None::<StartExecOptions>)
        .await
        .map_err(|_| anyhow!("{what} exec start failed"))?
    {
        StartExecResults::Attached { input, output } => Ok((exec.id, input, output)),
        StartExecResults::Detached => bail!("{what} exec detached"),
    }
}

/// Run a short step to completion and require a zero exit code.
async fn run_step(
    docker: &Docker,
    container_id: &str,
    script: &'static str,
    env: Option<Vec<String>>,
    what: &str,
) -> Result<()> {
    let (exec_id, _input, mut output) =
        start_exec(docker, container_id, sh(script), env, false, what).await?;
    while let Some(frame) = output.next().await {
        frame.map_err(|_| anyhow!("{what} output read failed"))?;
    }
    confirm_exec_exit(docker, &exec_id, what).await
}

fn spawn_age(mut command: Command) -> Result<Child> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| anyhow!("age could not start on the agent"))
}

async fn check_age(child: &mut Child, what: &str) -> Result<()> {
    let status = child
        .wait()
        .await
        .map_err(|_| anyhow!("{what} status missing"))?;
    match status.code() {
        Some(0) => Ok(()),
        Some(127) => bail!("{what} failed: age is not installed on the agent"),
        _ => bail!("{what} failed"),
    }
}

async fn send_chunks(
    mut source: impl AsyncRead + Unpin,
    tx: &mpsc::Sender<Result<DumpChunk, Status>>,
) -> Result<u64> {
    let mut total = 0;
    loop {
        let mut data = Vec::new();
        (&mut source)
            .take(DUMP_CHUNK_SIZE as u64)
            .read_to_end(&mut data)
            .await
            .map_err(|_| anyhow!("dump output read failed"))?;
        if data.is_empty() {
            return Ok(total);
        }
        total += data.len() as u64;
        tx.send(Ok(DumpChunk { data }))
            .await
            .map_err(|_| anyhow!("dump receiver dropped"))?;
    }
}

/// Copy the dump into `sink`, closing it only once the command succeeded.
async fn copy_dump(
    docker: &Docker,
    exec_id: &str,
    mut output: ExecOutput,
    mut sink: impl AsyncWrite + Unpin,
) -> Result<()> {
    let mut received = false;
    while let Some(frame) = output.next().await {
        let frame = frame.map_err(|_| anyhow!("dump output read failed"))?;
        if let LogOutput::StdOut { message } = frame {
            received |= !message.is_empty();
            sink.write_all(&message)
                .await
                .map_err(|_| anyhow!("dump output write failed"))?;
        }
    }
    confirm_exec_exit(docker, exec_id, "dump").await?;
    ensure!(received, "dump command produced no data");
    sink.shutdown()
        .await
        .map_err(|_| anyhow!("dump output close failed"))
}

/// Stream a dump, encrypted for `recipient` when it is set. An error means the
/// chunks already sent are not a usable backup.
pub(super) async fn dump(
    docker: Docker,
    container_id: &str,
    kind: &str,
    recipient: &str,
    tx: &mpsc::Sender<Result<DumpChunk, Status>>,
) -> Result<()> {
    let cmd = dump_cmd(kind)?;
    let env = exec_env(&docker, container_id, kind).await?;
    let mut age = if recipient.is_empty() {
        None
    } else {
        let mut command = Command::new("age");
        command.args(["-r", recipient]);
        Some(spawn_age(command)?)
    };
    let (exec_id, _input, output) =
        start_exec(&docker, container_id, cmd, env, false, "dump").await?;

    if let Some(age) = &mut age {
        let (Some(stdin), Some(stdout)) = (age.stdin.take(), age.stdout.take()) else {
            bail!("age pipes missing");
        };
        tokio::try_join!(
            copy_dump(&docker, &exec_id, output, stdin),
            send_chunks(stdout, tx)
        )?;
        check_age(age, "dump encryption").await?;
    } else {
        let (sink, source) = tokio::io::duplex(256 * 1024);
        tokio::try_join!(
            copy_dump(&docker, &exec_id, output, sink),
            send_chunks(source, tx)
        )?;
    }
    tracing::info!(container_id = %container_id, kind = %kind, "dump completed");
    Ok(())
}

async fn next_data(
    stream: &mut (impl Stream<Item = Result<RestoreChunk, Status>> + Unpin),
) -> Result<Option<Vec<u8>>> {
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| anyhow!("restore stream read failed"))?;
        let Some(restore_chunk::Payload::Data(data)) = chunk.payload else {
            bail!("expected restore data");
        };
        if !data.is_empty() {
            return Ok(Some(data));
        }
    }
    Ok(None)
}

/// Feed the database command and drain its output. The input is closed
/// cleanly only when `data` ended without error, and PostgreSQL commits only
/// then: a failed transfer leaves the database as it was.
async fn restore_io<T, E>(
    kind: &str,
    mut input: impl AsyncWrite + Unpin,
    mut output: impl Stream<Item = Result<T, E>> + Unpin,
    mut data: impl Stream<Item = Result<Vec<u8>>> + Unpin,
) -> Result<()> {
    let write = async {
        let mut received = false;
        while let Some(data) = data.next().await {
            let data = data?;
            if !received {
                let magic = &b"REDIS"[..data.len().min(5)];
                ensure!(
                    kind != "redis" || data.starts_with(magic),
                    "redis restore requires an RDB snapshot"
                );
                if kind == "postgres" {
                    input
                        .write_all(b"BEGIN;\n")
                        .await
                        .map_err(|_| anyhow!("restore input write failed"))?;
                }
            }
            received = true;
            input
                .write_all(&data)
                .await
                .map_err(|_| anyhow!("restore input write failed"))?;
        }
        ensure!(received, "empty restore data");
        if kind == "postgres" {
            input
                .write_all(b"\nCOMMIT;\n")
                .await
                .map_err(|_| anyhow!("restore input write failed"))?;
        }
        input
            .shutdown()
            .await
            .map_err(|_| anyhow!("restore input shutdown failed"))
    };
    // Drain both channels concurrently. SQL and diagnostics may contain secrets.
    let drain = async {
        while let Some(frame) = output.next().await {
            frame.map_err(|_| anyhow!("restore output read failed"))?;
        }
        Ok::<(), anyhow::Error>(())
    };
    tokio::try_join!(write, drain)?;
    Ok(())
}

/// Send the ciphertext to age. When age stops reading, its exit status tells why.
async fn feed_age(
    mut stdin: impl AsyncWrite + Unpin,
    identity: &str,
    mut stream: impl Stream<Item = Result<RestoreChunk, Status>> + Unpin,
) -> Result<()> {
    if stdin.write_all(identity.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err()
    {
        return Ok(());
    }
    while let Some(data) = next_data(&mut stream).await? {
        if stdin.write_all(&data).await.is_err() {
            return Ok(());
        }
    }
    let _ = stdin.shutdown().await;
    Ok(())
}

/// Plaintext produced by age, followed by an error if decryption failed.
fn decrypted(
    stdout: impl AsyncRead + Send + Unpin + 'static,
    child: Child,
) -> impl Stream<Item = Result<Vec<u8>>> + Unpin {
    Box::pin(futures::stream::unfold(
        Some((stdout, child)),
        |state| async {
            let (mut stdout, mut child) = state?;
            let mut data = vec![0; 64 * 1024];
            match stdout.read(&mut data).await {
                Ok(0) => match check_age(&mut child, "backup decryption").await {
                    Ok(()) => None,
                    Err(error) => Some((Err(error), None)),
                },
                Ok(size) => {
                    data.truncate(size);
                    Some((Ok(data), Some((stdout, child))))
                }
                Err(_) => Some((Err(anyhow!("backup decryption read failed")), None)),
            }
        },
    ))
}

/// Restore a dump made by [`dump`] and confirm the final status.
pub(super) async fn restore(
    docker: Docker,
    container_id: &str,
    kind: &str,
    identity: &str,
    stream: impl Stream<Item = Result<RestoreChunk, Status>> + Unpin,
) -> Result<()> {
    let encrypted = !identity.is_empty();
    let identity = identity.trim();
    ensure!(
        !encrypted
            || (!identity.is_empty()
                && identity.len() <= 1024
                && !identity.contains(['\n', '\r', '\0'])),
        "expected one age identity"
    );
    let cmd = restore_cmd(kind)?;
    let what = format!("{kind} restore");
    let env = exec_env(&docker, container_id, kind).await?;
    let mut age = if encrypted {
        let mut command = Command::new("sh");
        command.args(["-c", AGE_DECRYPT]);
        Some(spawn_age(command)?)
    } else {
        None
    };
    let (exec_id, input, output) =
        start_exec(&docker, container_id, cmd, env.clone(), true, &what).await?;

    if let Some(mut age) = age.take() {
        let (Some(stdin), Some(stdout)) = (age.stdin.take(), age.stdout.take()) else {
            bail!("age pipes missing");
        };
        tokio::try_join!(
            feed_age(stdin, identity, stream),
            restore_io(kind, input, output, decrypted(stdout, age))
        )?;
    } else {
        let data = Box::pin(futures::stream::try_unfold(stream, |mut stream| async {
            Ok(next_data(&mut stream).await?.map(|data| (data, stream)))
        }));
        restore_io(kind, input, output, data).await?;
    }
    confirm_exec_exit(&docker, &exec_id, &what).await?;

    if kind == "redis" {
        // Not cancellable: a caller that goes away between the swap and the
        // restart would leave the server running with saving turned off.
        let id = container_id.to_string();
        tokio::spawn(async move { load_redis_snapshot(&docker, &id, env).await })
            .await
            .map_err(|_| anyhow!("redis restore interrupted"))??;
    }
    tracing::info!(container_id = %container_id, kind = %kind, "restore completed");
    Ok(())
}

/// Redis only loads a snapshot at startup.
async fn load_redis_snapshot(
    docker: &Docker,
    container_id: &str,
    env: Option<Vec<String>>,
) -> Result<()> {
    run_step(docker, container_id, REDIS_SWAP, env.clone(), "redis swap").await?;
    docker
        .restart_container(
            container_id,
            Some(RestartContainerOptions {
                t: Some(30),
                ..Default::default()
            }),
        )
        .await
        .map_err(|_| anyhow!("redis restart failed after restore"))?;
    run_step(docker, container_id, REDIS_WAIT, env, "redis reload").await
}

#[cfg(test)]
mod tests {
    use super::*;
    use bollard::models::ContainerCreateBody;
    use bollard::query_parameters::{CreateContainerOptions, RemoveContainerOptions};
    use futures::stream;

    fn chunk(data: &[u8]) -> Result<RestoreChunk, Status> {
        Ok(RestoreChunk {
            payload: Some(restore_chunk::Payload::Data(data.to_vec())),
        })
    }

    #[test]
    fn only_a_confirmed_successful_exit_completes_a_transfer() {
        assert!(check_exec_exit("dump", Some(false), Some(0)).is_ok());
        assert!(check_exec_exit("dump", Some(true), Some(0)).is_err());
        assert!(check_exec_exit("dump", None, Some(0)).is_err());
        assert!(check_exec_exit("dump", Some(false), None).is_err());
        assert!(check_exec_exit("dump", Some(false), Some(3)).is_err());
    }

    #[test]
    fn commands_use_container_credentials_and_reject_unknown_engines() {
        for script in [POSTGRES_DUMP, POSTGRES_RESTORE] {
            assert!(script.contains(r#"-U "${POSTGRES_USER:-ploydok}" -d "${POSTGRES_DB:-app}""#));
        }
        for kind in ["libsql", ""] {
            assert!(dump_cmd(kind).is_err());
            assert!(restore_cmd(kind).is_err());
            assert!(!supports_transfer(kind));
        }
        for kind in ["postgres", "redis", "mongo", "mysql", "mariadb"] {
            assert!(supports_transfer(kind));
        }
        let cmd = ["--requirepass", "secret"].map(String::from);
        assert_eq!(redis_auth(&cmd).unwrap(), "REDISCLI_AUTH=secret");
        assert!(redis_auth(&cmd[..1]).is_none());
        assert!(redis_auth(&[]).is_none());
    }

    #[test]
    fn mysql_and_mariadb_commands_keep_secrets_off_argv() {
        let mysql_dump = dump_cmd("mysql").unwrap();
        let mysql_restore = restore_cmd("mysql").unwrap();
        let mariadb_dump = dump_cmd("mariadb").unwrap();
        let mariadb_restore = restore_cmd("mariadb").unwrap();

        assert_eq!(mysql_dump[0], "sh");
        assert_eq!(mysql_restore[0], "sh");
        assert_eq!(mariadb_dump[0], "sh");
        assert_eq!(mariadb_restore[0], "sh");

        for script in [MYSQL_DUMP, MARIADB_DUMP] {
            assert!(script.contains("--single-transaction"));
            assert!(script.contains("--routines"));
            assert!(script.contains("--triggers"));
            assert!(script.contains("--defaults-extra-file=\"$cnf\""));
            assert!(!script.contains("--password"));
            assert!(!script.contains(" -p"));
            assert!(!script.contains("MYSQL_PWD"));
        }
        assert!(MYSQL_DUMP.contains("mysqldump --defaults-extra-file"));
        assert!(MARIADB_DUMP.contains("mariadb-dump --defaults-extra-file"));
        assert!(MYSQL_DUMP.contains("${MYSQL_ROOT_PASSWORD:-}"));
        assert!(MARIADB_DUMP.contains("${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-}}"));

        for script in [MYSQL_RESTORE, MARIADB_RESTORE] {
            assert!(script.contains("--defaults-extra-file=\"$cnf\""));
            assert!(script.contains("--binary-mode"));
            assert!(!script.contains("--password"));
            assert!(!script.contains(" -p"));
            assert!(!script.contains("MYSQL_PWD"));
        }
        assert!(MYSQL_RESTORE.contains("mysql --defaults-extra-file"));
        assert!(MARIADB_RESTORE.contains("mariadb --defaults-extra-file"));

        // The joined argv is what `ps` would show for the exec.
        for cmd in [mysql_dump, mysql_restore, mariadb_dump, mariadb_restore] {
            let argv = cmd.join(" ");
            assert!(!argv.contains("--password"));
            assert!(!argv.contains("MYSQL_PWD="));
        }
    }

    #[tokio::test]
    async fn postgres_commits_only_after_a_complete_transfer() {
        let mut written = Vec::new();
        let output = stream::empty::<Result<(), ()>>();
        let data = stream::iter([Ok(b"SELECT 1;".to_vec())]);
        restore_io("postgres", &mut written, output, data)
            .await
            .unwrap();
        assert_eq!(written, b"BEGIN;\nSELECT 1;\nCOMMIT;\n");

        let mut written = Vec::new();
        let output = stream::empty::<Result<(), ()>>();
        let data = stream::iter([Ok(b"SELECT 1;".to_vec()), Err(anyhow!("truncated"))]);
        let restore = restore_io("postgres", &mut written, output, data);
        assert_eq!(restore.await.unwrap_err().to_string(), "truncated");
        assert_eq!(written, b"BEGIN;\nSELECT 1;");
    }

    #[tokio::test]
    async fn redis_accepts_only_snapshots() {
        for (data, accepted) in [(&b"REDIS0012"[..], true), (b"*1\r\n", false)] {
            let mut written = Vec::new();
            let output = stream::empty::<Result<(), ()>>();
            let data = stream::iter([Ok(data.to_vec())]);
            let result = restore_io("redis", &mut written, output, data).await;
            assert_eq!(result.is_ok(), accepted);
            assert_eq!(written.is_empty(), !accepted);
        }
    }

    #[tokio::test]
    async fn restore_rejects_empty_data_and_redacts_output_errors() {
        let output = stream::empty::<Result<(), ()>>();
        let restore = restore_io("postgres", tokio::io::sink(), output, stream::empty());
        assert!(restore.await.is_err());
        let output = stream::iter([Err::<(), _>("private output")]);
        let error = restore_io("postgres", tokio::io::sink(), output, stream::pending())
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "restore output read failed");
    }

    // ── Real round trips ────────────────────────────────────────────────────
    // cargo test -p ploydok-agent --lib round_trip -- --ignored --test-threads=1
    // Needs Docker with the images cached; `age` and `age-keygen` on PATH.

    struct Database {
        docker: Docker,
        id: String,
        kind: &'static str,
    }

    impl Database {
        async fn start(
            kind: &'static str,
            image: &str,
            env: &[&str],
            cmd: &[&str],
            ready: &str,
        ) -> Self {
            let docker = Docker::connect_with_local_defaults().unwrap();
            let name = format!("fix-backup-{kind}-{}", std::process::id());
            let strings = |v: &[&str]| Some(v.iter().map(|s| s.to_string()).collect::<Vec<_>>());
            let id = docker
                .create_container(
                    Some(CreateContainerOptions {
                        name: Some(name),
                        ..Default::default()
                    }),
                    ContainerCreateBody {
                        image: Some(image.into()),
                        env: strings(env),
                        cmd: if cmd.is_empty() { None } else { strings(cmd) },
                        ..Default::default()
                    },
                )
                .await
                .unwrap()
                .id;
            docker.start_container(&id, None).await.unwrap();
            let db = Self { docker, id, kind };
            for _ in 0..60 {
                if db.sh(ready).await.0 {
                    return db;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            db.remove().await;
            panic!("{kind} never became ready");
        }

        /// Run a script with the container credentials and return its stdout.
        async fn sh(&self, script: &str) -> (bool, String) {
            let env = exec_env(&self.docker, &self.id, self.kind).await.unwrap();
            let cmd = vec!["sh", "-c", script];
            let (exec, _input, mut output) =
                start_exec(&self.docker, &self.id, cmd, env, false, "test")
                    .await
                    .unwrap();
            let mut text = String::new();
            while let Some(Ok(frame)) = output.next().await {
                text.push_str(&frame.to_string());
            }
            let ok = confirm_exec_exit(&self.docker, &exec, "test").await.is_ok();
            (ok, text.trim().to_string())
        }

        async fn dump(&self, recipient: &str) -> Result<Vec<u8>> {
            let (tx, mut rx) = mpsc::channel::<Result<DumpChunk, Status>>(32);
            let collect = async {
                let mut all = Vec::new();
                while let Some(chunk) = rx.recv().await {
                    all.extend(chunk.unwrap().data);
                }
                all
            };
            let run =
                async move { dump(self.docker.clone(), &self.id, self.kind, recipient, &tx).await };
            let (result, data) = tokio::join!(run, collect);
            result.map(|()| data)
        }

        async fn restore(&self, data: &[u8], identity: &str) -> Result<()> {
            let chunks = stream::iter(data.chunks(50_000).map(chunk).collect::<Vec<_>>());
            restore(self.docker.clone(), &self.id, self.kind, identity, chunks).await
        }

        async fn remove(&self) {
            let options = RemoveContainerOptions {
                force: true,
                v: true,
                ..Default::default()
            };
            let _ = self.docker.remove_container(&self.id, Some(options)).await;
        }
    }

    fn age_keys() -> (String, String) {
        let output = std::process::Command::new("age-keygen").output().unwrap();
        let text = String::from_utf8(output.stdout).unwrap();
        let find = |marker: &str| {
            let line = text.lines().find(|l| l.contains(marker)).unwrap();
            line.rsplit(' ').next().unwrap().to_string()
        };
        (find("public key"), find("AGE-SECRET-KEY-"))
    }

    /// `change` alters the seeded data, `read` prints it.
    async fn round_trip(db: &Database, seed: &str, change: &str, read: &str) {
        assert!(db.sh(seed).await.0, "seed");
        let expected = db.sh(read).await;
        assert!(expected.0 && !expected.1.is_empty(), "{expected:?}");
        let (recipient, identity) = age_keys();
        for (recipient, identity) in [("", ""), (&*recipient, &*identity)] {
            let data = db.dump(recipient).await.unwrap();
            assert!(db.sh(change).await.0, "change");
            let changed = db.sh(read).await;
            assert_ne!(changed, expected);

            // None of these may alter the live data.
            // Mongo archives and MySQL dumps can apply a prefix before failing:
            // DDL commits immediately, so a truncated restore is not atomic.
            if !matches!(db.kind, "mongo" | "mysql" | "mariadb") {
                let truncated = &data[..data.len() - data.len() / 4];
                if !identity.is_empty() || db.kind == "redis" {
                    assert!(db.restore(truncated, identity).await.is_err());
                }
                assert!(db.restore(b"not a dump", identity).await.is_err());
                assert_eq!(db.sh(read).await, changed);
            } else if matches!(db.kind, "mysql" | "mariadb") {
                assert!(db.restore(b"not a dump", identity).await.is_err());
            }
            if !identity.is_empty() {
                let error = db.restore(&data, &age_keys().1).await.unwrap_err();
                assert!(!error.to_string().contains("AGE-SECRET-KEY"), "{error}");
                assert!(db.restore(&data, "").await.is_err());
                assert_eq!(db.sh(read).await, changed);
            }

            db.restore(&data, identity).await.unwrap();
            assert_eq!(db.sh(read).await, expected);
        }
    }

    async fn check(db: Database, seed: &str, change: &str, read: &str) {
        use futures::FutureExt;
        let run = std::panic::AssertUnwindSafe(round_trip(&db, seed, change, read));
        let result = run.catch_unwind().await;
        db.remove().await;
        if let Err(panic) = result {
            std::panic::resume_unwind(panic);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs Docker, postgres:16-alpine and age"]
    async fn postgres_round_trip() {
        let env = [
            "POSTGRES_USER=ploydok",
            "POSTGRES_PASSWORD=pg-secret",
            "POSTGRES_DB=app",
        ];
        let ready = "pg_isready -q -h 127.0.0.1 -U ploydok";
        let db = Database::start("postgres", "postgres:16-alpine", &env, &[], ready).await;
        check(
            db,
            "psql -q -v ON_ERROR_STOP=1 -U ploydok app -c \"CREATE TABLE t(id serial primary key, v text); \
             INSERT INTO t(v) SELECT md5(i::text) FROM generate_series(1,200000) i; \
             CREATE TABLE c(t_id int references t(id)); INSERT INTO c VALUES (7)\"",
            "psql -q -v ON_ERROR_STOP=1 -U ploydok app -c \"DELETE FROM c; UPDATE t SET v = 'x' WHERE id < 100\"",
            "psql -At -U ploydok app -c \"SELECT count(*), md5(string_agg(v, '' ORDER BY id)), \
             (SELECT count(*) FROM c) FROM t\"",
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs Docker, redis:7-alpine and age"]
    async fn redis_round_trip() {
        let cmd = ["--requirepass", "redis-secret"];
        let ready = "[ \"$(redis-cli PING)\" = PONG ]";
        let db = Database::start("redis", "redis:7-alpine", &[], &cmd, ready).await;
        check(
            db,
            "redis-cli EVAL \"for i=1,50000 do redis.call('SET','k'..i,redis.sha1hex(i)) end\" 0 && \
             redis-cli HSET h a 1 b 2 && redis-cli -n 3 SET other value",
            "redis-cli FLUSHALL && redis-cli SET k1 changed && redis-cli SAVE",
            "redis-cli DBSIZE; redis-cli GET k1; redis-cli GET k50000; redis-cli HGETALL h; \
             redis-cli -n 3 GET other; redis-cli CONFIG GET save",
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs Docker, mongo:7 and age"]
    async fn mongo_round_trip() {
        let env = [
            "MONGO_INITDB_ROOT_USERNAME=ploydok",
            "MONGO_INITDB_ROOT_PASSWORD=mongo-secret",
        ];
        let shell =
            "mongosh --quiet -u ploydok -p mongo-secret --authenticationDatabase admin app --eval";
        let ready = format!(
            "{shell} 'db.runCommand({{ping: 1}}).ok' && [ \"$(cat /proc/1/comm)\" = mongod ]"
        );
        let db = Database::start("mongo", "mongo:7", &env, &[], &ready).await;
        check(
            db,
            &format!("{shell} 'db.t.insertMany([...Array(5000).keys()].map(i => ({{_id: i, v: i}})))' >/dev/null"),
            &format!("{shell} 'db.t.updateMany({{_id: {{$lt: 100}}}}, {{$set: {{v: -1}}}}); db.t.deleteOne({{_id: 4999}})' >/dev/null"),
            &format!("{shell} 'JSON.stringify(db.t.aggregate([{{$group: {{_id: null, n: {{$sum: 1}}, s: {{$sum: \"$v\"}}}}}}]).toArray())'"),
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs Docker, mysql:8.4 and age"]
    async fn mysql_round_trip() {
        let env = [
            "MYSQL_DATABASE=app",
            "MYSQL_USER=ploydok",
            "MYSQL_PASSWORD=mysql-secret",
            "MYSQL_ROOT_PASSWORD=mysql-root-secret",
        ];
        let mysql = "mysql -uroot -pmysql-root-secret app -N -e";
        let ready = "mysqladmin ping -h 127.0.0.1 -uroot -pmysql-root-secret --silent";
        let db = Database::start("mysql", "mysql:8.4", &env, &[], ready).await;
        check(
            db,
            &format!(
                "{mysql} \"CREATE TABLE t(id int primary key, v varchar(64)); \
                 INSERT INTO t SELECT n, MD5(n) FROM (SELECT a.N + b.N * 10 + c.N * 100 + 1 AS n \
                 FROM (SELECT 0 N UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 \
                 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a, \
                 (SELECT 0 N UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 \
                 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b, \
                 (SELECT 0 N UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 \
                 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) c) s; \
                 CREATE TABLE c(t_id int); INSERT INTO c VALUES (7)\""
            ),
            &format!("{mysql} \"DELETE FROM c; UPDATE t SET v = 'x' WHERE id < 100\""),
            &format!("{mysql} \"SELECT count(*), SUM(CRC32(v)), (SELECT count(*) FROM c) FROM t\""),
        )
        .await;
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs Docker, mariadb:11.4 and age"]
    async fn mariadb_round_trip() {
        let env = [
            "MARIADB_DATABASE=app",
            "MARIADB_USER=ploydok",
            "MARIADB_PASSWORD=mariadb-secret",
            "MARIADB_ROOT_PASSWORD=mariadb-root-secret",
        ];
        let mysql = "mariadb -uroot -pmariadb-root-secret app -N -e";
        let ready = "mariadb-admin ping -h 127.0.0.1 -uroot -pmariadb-root-secret --silent";
        let db = Database::start("mariadb", "mariadb:11.4", &env, &[], ready).await;
        check(
            db,
            &format!(
                "{mysql} \"CREATE TABLE t(id int primary key, v varchar(64)); \
                 INSERT INTO t SELECT n, MD5(n) FROM (SELECT a.N + b.N * 10 + c.N * 100 + 1 AS n \
                 FROM (SELECT 0 N UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 \
                 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) a, \
                 (SELECT 0 N UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 \
                 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) b, \
                 (SELECT 0 N UNION SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 \
                 UNION SELECT 5 UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9) c) s; \
                 CREATE TABLE c(t_id int); INSERT INTO c VALUES (7)\""
            ),
            &format!("{mysql} \"DELETE FROM c; UPDATE t SET v = 'x' WHERE id < 100\""),
            &format!("{mysql} \"SELECT count(*), SUM(CRC32(v)), (SELECT count(*) FROM c) FROM t\""),
        )
        .await;
    }
}
