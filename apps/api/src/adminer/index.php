<?php
// SPDX-License-Identifier: AGPL-3.0-only
declare(strict_types=1);

namespace PloydokAdminer {
	const TARGET_COOKIE = "ploydok_adminer_target";
	const TOKEN_CONTEXT = "ploydok-adminer:v1";
	const DRIVER_KEYS = [
		"server",
		"pgsql",
		"sqlite",
		"oracle",
		"mssql",
		"elastic",
		"mongo",
		"clickhouse",
		"simpledb",
		"firebird",
	];

	function refuse(string $message): never {
		http_response_code(403);
		header("Content-Type: text/plain; charset=utf-8");
		header("Cache-Control: no-store");
		echo $message;
		exit;
	}

	/**
	 * Opens a token sealed by Ploydok (apps/api/src/adminer/index.ts):
	 * base64url(nonce[12] . tag[16] . ciphertext), AES-256-GCM.
	 */
	function open_token(mixed $token): ?array {
		$secret = (string) getenv("PLOYDOK_ADMINER_SECRET");
		if (!is_string($token) || strlen($token) > 4096 || strlen($secret) < 32) {
			return null;
		}
		$sealed = base64_decode(strtr($token, "-_", "+/"), true);
		if ($sealed === false || strlen($sealed) <= 28) {
			return null;
		}
		$json = openssl_decrypt(
			substr($sealed, 28),
			"aes-256-gcm",
			hash("sha256", $secret, true),
			OPENSSL_RAW_DATA,
			substr($sealed, 0, 12),
			substr($sealed, 12, 16),
			TOKEN_CONTEXT
		);
		$target = $json === false ? null : json_decode($json, true);
		if (!is_array($target) || !is_int($target["exp"] ?? null) || $target["exp"] <= time()) {
			return null;
		}
		foreach (["driver", "server", "database", "username"] as $key) {
			if (!is_string($target[$key] ?? null) || $target[$key] === "") {
				return null;
			}
		}
		return in_array($target["driver"], ["pgsql", "server"], true) ? $target : null;
	}

	function target(): ?array {
		static $target = false;
		if ($target === false) {
			$target = open_token($_COOKIE[TARGET_COOKIE] ?? null);
		}
		return $target;
	}

	/** The token arrives in a POST body: it never enters a URL or an access log. */
	function start_session(): never {
		$target = open_token($_POST["ploydok_token"]);
		if ($target === null) {
			refuse("This Adminer link is invalid or has expired. Open the database from Ploydok again.");
		}
		setcookie(TARGET_COOKIE, $_POST["ploydok_token"], [
			"expires" => $target["exp"],
			"path" => "/",
			"secure" => ($_SERVER["HTTP_X_FORWARDED_PROTO"] ?? "") === "https",
			"httponly" => true,
			"samesite" => "Lax",
		]);
		header("Cache-Control: no-store");
		header("Location: /?" . http_build_query([$target["driver"] => $target["server"]]), true, 303);
		exit;
	}

	function bootstrap_request(): void {
		if ($_SERVER["REQUEST_METHOD"] === "POST" && isset($_POST["ploydok_token"])) {
			start_session();
		}

		$target = target();
		if ($target === null) {
			refuse("Open a database from Ploydok to use Adminer.");
		}

		// One browser holds one target. A tab left open on another database must
		// not send its queries to this one.
		foreach (DRIVER_KEYS as $driverKey) {
			if (
				isset($_GET[$driverKey]) &&
				($driverKey !== $target["driver"] || $_GET[$driverKey] !== $target["server"])
			) {
				refuse("This tab belongs to another database. Open it from Ploydok again.");
			}
		}

		if (isset($_POST["auth"]) && is_array($_POST["auth"])) {
			$_POST["auth"]["driver"] = $target["driver"];
			$_POST["auth"]["server"] = $target["server"];
			$_POST["auth"]["db"] = $target["database"];
			$_POST["auth"]["username"] = $target["username"];
			unset($_POST["auth"]["permanent"]);
		}

		$_GET[$target["driver"]] = $target["server"];
		if (isset($_GET["username"])) {
			$_GET["username"] = $target["username"];
		}
		if (isset($_GET["db"])) {
			$_GET["db"] = $target["database"];
		}
	}

	function h(string $value): string {
		return htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, "UTF-8");
	}

	function adminer_object() {
		if (!class_exists(__NAMESPACE__ . "\\LockedTargetPlugin", false)) {
			final class LockedTargetPlugin extends \Adminer\Plugin {
				public function __construct(private array $target) {}

				public function credentials(): array {
					return [
						$this->target["server"],
						$this->target["username"],
						\Adminer\get_password(),
					];
				}

				public function login($login, $password) {
					if (
						\Adminer\DRIVER !== $this->target["driver"] ||
						\Adminer\SERVER !== $this->target["server"] ||
						\Adminer\DB !== $this->target["database"] ||
						$login !== $this->target["username"]
					) {
						return "This Adminer session is locked to the selected Ploydok database.";
					}
					return true;
				}

				public function permanentLogin($create = false) {
					return false;
				}

				public function loginFormField($name, $heading, $value) {
					if ($name === "password") {
						return $heading . $value . "\n";
					}

					$values = [
						"driver" => $this->target["driver"],
						"server" => $this->target["server"],
						"username" => $this->target["username"],
						"db" => $this->target["database"],
					];

					if (!array_key_exists($name, $values)) {
						return $heading . $value . "\n";
					}

					$display = $name === "driver" && $values[$name] === "server"
						? "MySQL / MariaDB"
						: $values[$name];

					return $heading
						. '<input value="' . h($display) . '" readonly autocapitalize="off">'
						. '<input type="hidden" name="auth[' . h($name) . ']" value="' . h($values[$name]) . '">'
						. "\n";
				}
			}
		}

		$plugins = [];
		foreach (glob("plugins-enabled/*.php") as $plugin) {
			$plugins[] = require($plugin);
		}
		$plugins[] = new LockedTargetPlugin(target());

		return new \Adminer\Plugins($plugins);
	}
}

namespace {
	\PloydokAdminer\bootstrap_request();

	if (basename($_SERVER["DOCUMENT_URI"] ?? $_SERVER["REQUEST_URI"]) === "adminer.css" && is_readable("adminer.css")) {
		header("Content-Type: text/css");
		readfile("adminer.css");
		exit;
	}

	function adminer_object() {
		return \PloydokAdminer\adminer_object();
	}

	require("adminer.php");
}
