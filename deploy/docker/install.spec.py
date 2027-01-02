"""Installer regressions using isolated files and stubbed host commands."""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

DEPLOY = Path(__file__).resolve().parent


class InstallerTests(unittest.TestCase):
    def test_execution_tcp_egress_excludes_private_overlay_peers(self):
        import ipaddress
        source = (DEPLOY / 'setup-k3s.sh').read_text()
        policy = source.split('name: execution-egress', 1)[1].split('\nYAML', 1)[0]
        exclusions = policy.split('except:', 1)[1].split('      ports:', 1)[0]
        networks = [ipaddress.ip_network(line.strip()[2:])
                    for line in exclusions.splitlines() if line.strip().startswith('- ')]
        for address in ('10.0.0.1', '172.16.0.1', '192.168.0.1',
                        '169.254.169.254', '100.64.0.1', '100.127.255.254'):
            with self.subTest(address=address):
                self.assertTrue(any(ipaddress.ip_address(address) in network for network in networks))
        self.assertFalse(any(ipaddress.ip_address('1.1.1.1') in network for network in networks))

    def _execution_policy(self):
        source = (DEPLOY / 'setup-k3s.sh').read_text()
        return source.split('name: execution-egress', 1)[1].split('\nYAML', 1)[0]

    def test_execution_tcp_egress_blocks_mail_and_host_control_plane_ports(self):
        import re
        public_rule = self._execution_policy().split('except:', 1)[1]
        allowed = set()
        for start, end in re.findall(r'port: (\d+)(?:\n\s+endPort: (\d+))?', public_rule):
            allowed.update(range(int(start), int(end or start) + 1))
        for port in (25, 465, 587, 2525, 2379, 2380, 6443, 9100, 9253, 9345, 10250, 10255, 10256):
            with self.subTest(blocked=port):
                self.assertNotIn(port, allowed)
        for port in (1, 22, 80, 443, 3306, 5432, 8080, 8443, 65535):
            with self.subTest(allowed=port):
                self.assertIn(port, allowed)

    def test_execution_plane_refresh_and_metadata_block_are_wired(self):
        source = (DEPLOY / 'setup-k3s.sh').read_text()
        self.assertIn('--execution-plane-only', source)
        # The refresh branch must exit before any K3s/gVisor install step.
        refresh = source.split('if [[ "$EXECUTION_PLANE_ONLY" == true ]]; then', 1)[1].split('\nfi\n', 1)[0]
        self.assertIn('apply_execution_plane', refresh)
        self.assertIn('install_metadata_block', refresh)
        self.assertIn('exit 0', refresh)
        self.assertNotIn('get.k3s.io', refresh)
        self.assertLess(source.index('install_metadata_block\n\n# ─── Step 1'), source.index('get.k3s.io'))
        self.assertIn('iptables -w -t raw -C PREROUTING -d 169.254.169.254/32 -j DROP', source)
        self.assertIn('Before=k3s.service', source)
        self.assertNotIn('-t raw -I OUTPUT', source)
        self.assertIn('resources: ["events"]', source)

    def test_execution_dns_only_reaches_the_cluster_resolver(self):
        dns_rule = self._execution_policy().split('egress:', 1)[1].split('ipBlock:', 1)[0]
        self.assertIn('kubernetes.io/metadata.name: kube-system', dns_rule)
        self.assertIn('k8s-app: kube-dns', dns_rule)
        self.assertIn('port: 53', dns_rule)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        source = (DEPLOY / "install.sh").read_text()
        self.assertTrue(source.endswith('main "$@"\n'))
        source = source.rsplit('main "$@"', 1)[0]
        source = source.replace('$EUID', '$INSTALL_TEST_EUID')
        source = source.replace('/var/log/supercheck', str(self.root / 'logs'))
        source = source.replace('/run/supercheck-install.lock', str(self.root / 'lock'))
        (self.root / 'functions.sh').write_text(source)

    def run_shell(self, body, code=0):
        result = subprocess.run(['bash', '-c', 'source "$TEST_ROOT/functions.sh"\n'
                                 'COMPOSE_DIR="$TEST_ROOT/compose"\n'
                                 'mkdir -p "$COMPOSE_DIR"\n' + body],
                                # Port overrides from the caller's shell would mask the .env fixtures.
                                env={**{k: v for k, v in os.environ.items() if k not in ('DB_HOST_PORT', 'REDIS_HOST_PORT', 'APP_HOST_PORT', 'RUSTFS_HOST_PORT')}, 'TEST_ROOT': str(self.root),
                                     'INSTALL_TEST_EUID': '0', 'NO_COLOR': '1', 'TMPDIR': str(self.root)},
                                text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def test_custom_project_rerun_uses_labels(self):
        self.run_shell(r'''COMPOSE_PROJECT_NAME=acme
port_in_use() { [[ "$1" == 3000 ]]; }
docker() {
  [[ "$*" == *"label=com.docker.compose.project=acme"* ]] || return 1
  echo '0.0.0.0:3000->3000/tcp'
}
check_ports
''')

    def test_unrelated_listener_is_rejected(self):
        self.run_shell(r'''port_in_use() { [[ "$1" == 3000 ]]; }
docker() { :; }
check_ports
''', 1)

    def test_local_postgres_listener_is_rejected(self):
        output = self.run_shell(r'''port_in_use() { [[ "$1" == 5432 ]]; }
docker() { :; }
check_ports
''', 1)
        self.assertIn('Port 5432', output)
        self.assertIn('DB_HOST_PORT', output)

    def test_moved_database_and_redis_ports_are_checked(self):
        output = self.run_shell(r'''printf 'DB_HOST_PORT=15432\nREDIS_HOST_PORT=16379\n' > "$COMPOSE_DIR/.env"
port_in_use() { [[ "$1" == 16379 ]]; }
docker() { :; }
check_ports
''', 1)
        self.assertIn('Port 16379', output)
        self.run_shell(r'''printf 'DB_HOST_PORT=15432\n' > "$COMPOSE_DIR/.env"
port_in_use() { [[ "$1" == 5432 ]]; }
docker() { :; }
check_ports
''')

    def test_moved_app_and_rustfs_ports_are_checked(self):
        compose = 'echo "APP_HOST_PORT RUSTFS_HOST_PORT" > "$COMPOSE_DIR/docker-compose.yml"\n'
        output = self.run_shell(compose + r'''printf 'APP_HOST_PORT=13000\nRUSTFS_HOST_PORT=19000\n' > "$COMPOSE_DIR/.env"
port_in_use() { [[ "$1" == 19000 ]]; }
docker() { :; }
check_ports
''', 1)
        self.assertIn('Port 19000', output)
        self.assertIn('RUSTFS_HOST_PORT', output)
        output = self.run_shell(compose + r'''printf 'APP_HOST_PORT=13000\n' > "$COMPOSE_DIR/.env"
port_in_use() { [[ "$1" == 13000 ]]; }
docker() { :; }
check_ports
''', 1)
        self.assertIn('Port 13000', output)
        output = self.run_shell(compose + r'''printf 'APP_HOST_PORT="13000" # moved\n' > "$COMPOSE_DIR/.env"
port_in_use() { [[ "$1" == 3000 ]]; }
docker() { :; }
check_ports
app_host_port
''')
        self.assertIn('13000', output)

    def test_app_port_needs_a_compose_file_that_reads_it(self):
        # An older release's Compose file still publishes 3000, so the installer must probe 3000.
        output = self.run_shell(r'''echo 'ports: 3000' > "$COMPOSE_DIR/docker-compose.yml"
printf 'APP_HOST_PORT=13000\n' > "$COMPOSE_DIR/.env"
app_host_port
''')
        self.assertEqual(output.strip(), '3000')

    def test_requested_app_port_is_used_before_the_source_is_fetched(self):
        output = self.run_shell(r'''export APP_HOST_PORT=13000
app_host_port
''')
        self.assertEqual(output.strip(), '13000')

    def test_empty_shell_port_overrides_env_file(self):
        # Compose treats an exported empty value as unset for ${VAR:-default}, not as "read .env".
        output = self.run_shell(r'''echo "APP_HOST_PORT" > "$COMPOSE_DIR/docker-compose.yml"
printf 'APP_HOST_PORT=13000\n' > "$COMPOSE_DIR/.env"
export APP_HOST_PORT=
app_host_port
''')
        self.assertEqual(output.strip(), '3000')

    def test_invalid_and_duplicate_ports_are_rejected(self):
        compose = 'echo "APP_HOST_PORT RUSTFS_HOST_PORT" > "$COMPOSE_DIR/docker-compose.yml"\n'
        for value in ('3001x', '0', '70000'):
            with self.subTest(value=value):
                output = self.run_shell(compose + f"export APP_HOST_PORT={value}\n" + r'''port_in_use() { false; }
docker() { :; }
check_ports
''', 1)
                self.assertIn('1 to 65535', output)
        output = self.run_shell(compose + r'''export APP_HOST_PORT=9000
port_in_use() { false; }
docker() { :; }
check_ports
''', 1)
        self.assertIn('Port 9000 is set for two', output)

    def test_generated_env_keeps_ports_moved_for_this_run(self):
        output = self.run_shell(r'''cd "$COMPOSE_DIR"
printf '#!/bin/bash\necho SECRET=x > "$SUPERCHECK_ENV_FILE"\n' > init-secrets.sh
compose_dir() { echo "$COMPOSE_DIR"; }
MODE=local APP_HOST_PORT=3001 generate_config
cat .env
''')
        self.assertIn('APP_HOST_PORT=3001', output)
        self.assertNotIn('DB_HOST_PORT', output)

    def test_env_port_with_carriage_return_is_checked(self):
        output = self.run_shell(r'''printf 'DB_HOST_PORT=15432\r\n' > "$COMPOSE_DIR/.env"
port_in_use() { [[ "$1" == 15432 ]]; }
docker() { :; }
check_ports
''', 1)
        self.assertIn('Port 15432', output)

    def test_exported_database_port_overrides_env_file(self):
        self.run_shell(r'''export DB_HOST_PORT=15432
port_in_use() { [[ "$1" == 5432 ]]; }
docker() { :; }
check_ports
''')

    def test_failed_migration_volume_does_not_unlock_install(self):
        output = self.run_shell(r'''uname() { [[ "$1" == -s ]] && echo Linux || echo x86_64; }
os_field() { [[ "$1" == ID ]] && echo ubuntu || echo 24.04; }
awk() { if [[ "$*" == *MemTotal* ]]; then echo 8000000; else cat >/dev/null; echo 20; fi; }
nproc() { echo 2; }
df() { echo placeholder; }
curl() { :; }
docker() { [[ "$*" == 'volume ls -q' ]] && printf '%s\n' supercheck_minio-data supercheck_rustfs-data || true; }
echo 'S3_ENDPOINT=http://minio:9000' > "$COMPOSE_DIR/.env"
preflight
''', 1)
        self.assertIn('MinIO', output)

    def test_domain_switch_updates_only_previous_origins(self):
        self.run_shell(r'''cat > "$COMPOSE_DIR/.env" <<'EOF'
BETTER_AUTH_SECRET=fixture
COMPOSE_PROFILES=private-agent,https
APP_DOMAIN=old.example.com
ACME_EMAIL=old@example.com
STATUS_PAGE_DOMAIN=status.example.com
NEXT_PUBLIC_APP_URL=https://old.example.com
APP_URL=https://old.example.com
BETTER_AUTH_URL=https://custom-auth.example.com
EOF
DOMAIN=new.example.com
EMAIL=new@example.com
apply_public_config
''')
        config = (self.root / 'compose/.env').read_text()
        self.assertIn('NEXT_PUBLIC_APP_URL=https://new.example.com', config)
        self.assertIn('APP_URL=https://new.example.com', config)
        self.assertIn('BETTER_AUTH_URL=https://custom-auth.example.com', config)
        self.assertIn('STATUS_PAGE_DOMAIN=status.example.com', config)
        self.assertIn('BETTER_AUTH_SECRET=fixture', config)
        self.assertEqual((self.root / 'compose/.env').stat().st_mode & 0o777, 0o600)

    def test_selected_version_is_saved_without_changing_secrets(self):
        self.run_shell(r'''printf '%s\n' BETTER_AUTH_SECRET=fixture SUPERCHECK_VERSION=1.3.6 > "$COMPOSE_DIR/.env"
USING_THIS_CHECKOUT=false
VERSION_SET=true
VERSION=1.4.0
persist_version
''')
        self.assertEqual((self.root / 'compose/.env').read_text(),
                         'BETTER_AUTH_SECRET=fixture\nSUPERCHECK_VERSION=1.4.0\n')

    def test_checkout_version_flag_is_ignored(self):
        self.run_shell(r'''echo SUPERCHECK_VERSION=1.3.6 > "$COMPOSE_DIR/.env"
USING_THIS_CHECKOUT=true
VERSION_SET=true
VERSION=1.4.0
persist_version
''')
        self.assertEqual((self.root / 'compose/.env').read_text(), 'SUPERCHECK_VERSION=1.3.6\n')

    def test_invalid_release_fails_before_installing_packages(self):
        output = self.run_shell(r'''USING_THIS_CHECKOUT=false
VERSION=9.9.9
curl() { return 22; }
INSTALL_DIR="$TEST_ROOT/target"
COMPOSE_DIR=""
MODE=local
preflight() { :; }
check_ports() { :; }
docker_ready() { return 1; }
git() { return 2; }
install_prerequisites() { touch "$TEST_ROOT/packages-installed"; }
main
''', 1)
        self.assertIn('Release v9.9.9', output)
        self.assertFalse((self.root / 'packages-installed').exists())

    def test_no_flag_rerun_does_not_pin_a_new_default(self):
        self.run_shell(r'''echo BETTER_AUTH_SECRET=fixture > "$COMPOSE_DIR/.env"
USING_THIS_CHECKOUT=false
SOURCE_FETCHED=false
VERSION_SET=false
VERSION=1.4.0
persist_version
''')
        self.assertEqual((self.root / 'compose/.env').read_text(), 'BETTER_AUTH_SECRET=fixture\n')

    def test_https_and_version_changes_keep_separate_backups(self):
        self.run_shell(r'''printf '%s\n' BETTER_AUTH_SECRET=fixture APP_DOMAIN=old.example.com > "$COMPOSE_DIR/.env"
date() { echo 20261013120000; }
DOMAIN=new.example.com
EMAIL=admin@example.com
apply_public_config
USING_THIS_CHECKOUT=false
VERSION_SET=true
VERSION=1.4.0
persist_version
''')
        backups = list((self.root / 'compose').glob('.env.bak-*'))
        self.assertEqual(len(backups), 2)
        self.assertTrue(any('APP_DOMAIN=old.example.com' in p.read_text() for p in backups))
        self.assertTrue(all(p.stat().st_mode & 0o777 == 0o600 for p in backups))

    def test_quoted_local_urls_follow_https_configuration(self):
        self.run_shell(r'''cat > "$COMPOSE_DIR/.env" <<'EOF'
BETTER_AUTH_SECRET=fixture
APP_URL="http://localhost:3000"
BETTER_AUTH_URL='http://127.0.0.1:3000'
NEXT_PUBLIC_APP_URL=https://custom.example.com
EOF
DOMAIN=new.example.com
EMAIL=admin@example.com
apply_public_config
''')
        config = (self.root / 'compose/.env').read_text()
        self.assertNotIn('localhost', config)
        self.assertNotIn('127.0.0.1', config)
        self.assertIn('APP_URL=https://new.example.com', config)
        self.assertIn('NEXT_PUBLIC_APP_URL=https://custom.example.com', config)

    def test_stale_env_temporary_files_are_private_before_writes(self):
        self.run_shell(r'''printf '%s\n' BETTER_AUTH_SECRET=fixture APP_URL=https://old.example.com APP_DOMAIN=old.example.com > "$COMPOSE_DIR/.env"
touch "$COMPOSE_DIR/.env.new" "$COMPOSE_DIR/.env.filtered"
chmod 644 "$COMPOSE_DIR/.env.new" "$COMPOSE_DIR/.env.filtered"
grep() {
  if [[ "$1" == -v ]] && [[ "$*" == *SUPERCHECK_VERSION* || "$*" == *COMPOSE_PROFILES* ]]; then
    [[ $(find .env.new -perm -004 -print) == '' ]] || exit 90
  fi
  command grep "$@"
}
sed() {
  if [[ "$*" == *'.env.new'* ]]; then
    [[ $(find .env.filtered -perm -004 -print) == '' ]] || exit 90
  fi
  command sed "$@"
}
DOMAIN=new.example.com
EMAIL=admin@example.com
apply_public_config
touch .env.new
chmod 644 .env.new
USING_THIS_CHECKOUT=false
VERSION_SET=true
VERSION=1.4.0
persist_version
''')

    def test_existing_admin_permissions_fixed_before_gvisor_failure(self):
        k3s = (DEPLOY / 'setup-k3s.sh').read_text().replace('$EUID', '$INSTALL_TEST_EUID')
        for prefix in ['/etc/rancher/k3s', '/etc/systemd/system', '/usr/local/bin']:
            k3s = k3s.replace(prefix, str(self.root / prefix.lstrip('/')))
        (self.root / 'setup-fixture.sh').write_text(k3s)
        admin = self.root / 'etc/rancher/k3s/k3s.yaml'
        admin.parent.mkdir(parents=True)
        admin.write_text('fixture')
        admin.chmod(0o644)
        service = self.root / 'etc/systemd/system/k3s.service'
        service.parent.mkdir(parents=True)
        service.write_text("ExecStart=k3s \\\n '--write-kubeconfig-mode' \\\n '644' \\\n")
        self.run_shell(r'''uname() { [[ "$1" == -s ]] && echo Linux || echo x86_64; }
sha512sum() { :; }
bzip2() { :; }
ip() { echo '1.1.1.1 via 10.0.0.1 dev eth0 src 10.0.0.2'; }
k3s() { :; }
systemctl() { :; }
curl() { return 22; }
source "$TEST_ROOT/setup-fixture.sh"
''', 22)
        self.assertEqual(admin.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("'644'", service.read_text())

    def _k3s_age_warning(self, installed):
        source = (DEPLOY / 'setup-k3s.sh').read_text()
        self.assertIn('\nwarn_outdated_k3s() {', source)
        start = source.index('warn_outdated_k3s() {')
        function = source[start:source.index('\n}', start) + 2]
        pinned = next(line for line in source.splitlines() if line.startswith('K3S_VERSION='))
        output = self.root / 'k3s-age'
        self.run_shell(f'''{pinned}
warn() {{ echo "$*"; }}
k3s() {{ printf '%s\\n' "{installed}" "go version go1.24"; }}
{function}
warn_outdated_k3s >"$TEST_ROOT/k3s-age"
''')
        return output.read_text()

    def test_older_installed_k3s_is_reported_with_the_upgrade_steps(self):
        import re
        source = (DEPLOY / 'setup-k3s.sh').read_text()
        minor = int(re.search(r'^K3S_VERSION="v1\.(\d+)\.', source, re.M).group(1))
        # Kubernetes 1.34 stopped receiving fixes in October 2026.
        self.assertGreaterEqual(minor, 35)
        for older in ('k3s version v1.32.10+k3s1 (1c5d65ce)', f'k3s version v1.{minor - 1}.1+k3s1 (abc)'):
            with self.subTest(installed=older):
                warning = self._k3s_age_warning(older)
                self.assertIn(older.split()[2], warning)
                self.assertIn('self-hosted#upgrade-k3s', warning)
        for current in (f'k3s version v1.{minor}.0+k3s1 (abc)', f'k3s version v1.{minor + 1}.0+k3s1 (abc)', ''):
            with self.subTest(installed=current):
                self.assertEqual(self._k3s_age_warning(current), '')

    def test_documented_k3s_upgrade_reaches_the_pinned_version_without_skipping_a_minor(self):
        import re
        source = (DEPLOY / 'setup-k3s.sh').read_text()
        pinned = re.search(r'^K3S_VERSION="([^"]+)"', source, re.M).group(1)
        docs = (DEPLOY.parents[1] / 'docs/content/docs/app/deployment/self-hosted.mdx').read_text()
        loop = re.search(r'^for version in (.+); do$', docs, re.M)
        self.assertIsNotNone(loop, 'self-hosted.mdx must list the K3s upgrade steps')
        versions = loop.group(1).split()
        self.assertEqual(versions[-1], pinned)
        minors = [int(version.split('.')[1]) for version in versions]
        self.assertEqual(minors, list(range(33, minors[-1] + 1)))

    def test_completed_migration_and_explicit_ignore_are_accepted(self):
        for endpoint, ignore in [('http://rustfs:9000', 'false'), ('http://minio:9000', 'true')]:
            with self.subTest(endpoint=endpoint, ignore=ignore):
                self.run_shell(r'''uname() { [[ "$1" == -s ]] && echo Linux || echo x86_64; }
os_field() { [[ "$1" == ID ]] && echo ubuntu || echo 24.04; }
awk() { if [[ "$*" == *MemTotal* ]]; then echo 8000000; else cat >/dev/null; echo 20; fi; }
nproc() { echo 2; }
df() { echo placeholder; }
curl() { :; }
docker() { [[ "$*" == 'volume ls -q' ]] && printf '%s\n' supercheck_minio-data supercheck_rustfs-data || true; }
''' + f'IGNORE_MINIO={ignore}\necho S3_ENDPOINT={endpoint} > "$COMPOSE_DIR/.env"\npreflight\n')

    def test_new_source_version_is_persisted_and_idempotent(self):
        self.run_shell(r'''echo BETTER_AUTH_SECRET=fixture > "$COMPOSE_DIR/.env"
USING_THIS_CHECKOUT=false
SOURCE_FETCHED=true
VERSION_SET=false
VERSION=1.4.0
unset SUPERCHECK_VERSION
persist_version
persist_version
''')
        self.assertIn('SUPERCHECK_VERSION=1.4.0', (self.root / 'compose/.env').read_text())
        self.assertEqual(len(list((self.root / 'compose').glob('.env.bak-*'))), 1)

    def test_existing_docker_still_installs_missing_network_tools(self):
        self.run_shell(r'''touch "$TEST_ROOT/docker-compose.yml" "$TEST_ROOT/init-secrets.sh" "$TEST_ROOT/setup-k3s.sh"
echo BETTER_AUTH_SECRET=fixture > "$TEST_ROOT/.env"
MODE=local
preflight() { :; }
check_ports() { :; }
docker_ready() { return 0; }
command() {
  [[ "$*" != '-v ip' ]] || return 1
  builtin command "$@"
}
install_prerequisites() { touch "$TEST_ROOT/packages-installed"; }
setup_sandbox() { :; }
pull_images() { :; }
start_stack() { :; }
dc() { [[ "$*" == config ]] && echo 'WORKER_IMAGE: worker:latest' || true; }
curl() { echo '{"status":"ok"}'; }
main
''')
        self.assertTrue((self.root / 'packages-installed').exists())

    def test_worker_credential_is_private_before_final_chmod(self):
        source = (DEPLOY / 'setup-k3s.sh').read_text()
        start = source.index('WORKER_KUBECONFIG_TMP="$(mktemp')
        end = source.index('log "Restricted worker kubeconfig', start)
        snippet = source[start:end]
        self.run_shell(r'''WORKER_KUBECONFIG="$TEST_ROOT/worker.kubeconfig"
API_SERVER=https://fixture
CA_DATA=fixture
TOKEN=fixture
chgrp() { :; }
chmod() {
  [[ $(find "$2" -perm -004 -print) == '' ]] || exit 90
  command chmod "$@"
}
umask 022
''' + snippet)
        self.assertEqual((self.root / 'worker.kubeconfig').stat().st_mode & 0o777, 0o440)
        self.assertEqual(len(list(self.root.glob('worker.kubeconfig.*'))), 0)

    def test_admin_mode_upgrade_handles_systemd_argument_formats(self):
        source = (DEPLOY / 'setup-k3s.sh').read_text()
        start = source.index('secure_kubeconfig() {')
        end = source.index('\n}', start) + 2
        function = source[start:end]
        for option in ["--write-kubeconfig-mode 0644", "'--write-kubeconfig-mode' '644'", '"--write-kubeconfig-mode=0644"']:
            with self.subTest(option=option):
                service = self.root / 'k3s.service'
                service.write_text(f'ExecStart=k3s server {option} --tls-san 192.168.0.64\n')
                admin = self.root / 'admin.yaml'
                admin.write_text('fixture')
                admin.chmod(0o644)
                self.run_shell(function + '\nsystemctl() { :; }\nsecure_kubeconfig "$TEST_ROOT/k3s.service" "$TEST_ROOT/admin.yaml"\n')
                self.assertNotIn('644', service.read_text())
                self.assertIn('600', service.read_text())
                self.assertIn('--tls-san 192.168.0.64', service.read_text())
                self.assertEqual(admin.stat().st_mode & 0o777, 0o600)

    def test_migration_keeps_private_unique_rollback_backups(self):
        migration = self.root / 'migration'
        migration.mkdir()
        (migration / 'migrate.sh').write_text((DEPLOY / 'migrate-minio-to-rustfs.sh').read_text())
        binaries = self.root / 'bin'
        binaries.mkdir()
        (binaries / 'docker').write_text(r'''#!/usr/bin/env bash
case "$*" in
  'compose ps -q minio') echo minio-id ;;
  inspect*) [[ "$*" == *com.docker.compose.project* ]] && echo fixture-project || echo fixture-network ;;
  *) exit 0 ;;
esac
''')
        (binaries / 'date').write_text('#!/bin/sh\necho 20261013120000\n')
        (binaries / 'chmod').write_text(r'''#!/usr/bin/env bash
if [[ "$*" == '600 .env.pre-rustfs' ]]; then
  [[ $(find .env.pre-rustfs -perm -004 -print) == '' ]] || touch "$TEST_ROOT/exposed-backup"
fi
exec /bin/chmod "$@"
''')
        for binary in binaries.iterdir():
            binary.chmod(0o755)
        original = 'S3_ENDPOINT=http://minio:9000\nAWS_ACCESS_KEY_ID=fixture\nAWS_SECRET_ACCESS_KEY=fixture\n'
        for attempt in range(3):
            expected_backup = original + ('COMPOSE_PROJECT_NAME=previous-project\n' if attempt else '')
            config = migration / '.env'
            config.write_text(expected_backup)
            config.chmod(0o644)
            self.run_shell('export PATH="$TEST_ROOT/bin:$PATH"\nbash "$TEST_ROOT/migration/migrate.sh" --yes\n')
            self.assertEqual((migration / '.env.pre-rustfs').read_text(), expected_backup)
            self.assertIn('COMPOSE_PROJECT_NAME=fixture-project\n', config.read_text())
            self.assertEqual(config.read_text().count('COMPOSE_PROJECT_NAME='), 1)
            self.assertEqual((migration / '.env.pre-rustfs').stat().st_mode & 0o777, 0o600)
            self.assertEqual(config.stat().st_mode & 0o777, 0o600)
            self.assertFalse((self.root / 'exposed-backup').exists())
            self.assertEqual(len(list(migration.glob('.env.pre-rustfs.*'))), attempt)

    def test_admin_permission_upgrade_allows_interrupted_first_start(self):
        source = (DEPLOY / 'setup-k3s.sh').read_text()
        start = source.index('secure_kubeconfig() {')
        end = source.index('\n}', start) + 2
        service = self.root / 'k3s.service'
        service.write_text('ExecStart=k3s server --write-kubeconfig-mode=644\n')
        self.run_shell(source[start:end] + '\nsystemctl() { :; }\nsecure_kubeconfig "$TEST_ROOT/k3s.service" "$TEST_ROOT/not-created.yaml"\n')
        self.assertIn('--write-kubeconfig-mode=600', service.read_text())
        self.assertFalse((self.root / 'not-created.yaml').exists())

    def test_invalid_version_does_not_modify_an_existing_standalone_install(self):
        self.run_shell(r'''INSTALL_DIR="$TEST_ROOT/target"
COMPOSE_DIR=""
mkdir -p "$INSTALL_DIR/deploy/docker"
touch "$INSTALL_DIR/deploy/docker/init-secrets.sh"
printf '%s\n' BETTER_AUTH_SECRET=fixture SUPERCHECK_VERSION=1.3.6 > "$INSTALL_DIR/deploy/docker/.env"
MODE=local
VERSION_SET=true
VERSION=9.9.9
preflight() { :; }
check_ports() { :; }
docker_ready() { return 1; }
curl() { return 22; }
install_prerequisites() { touch "$TEST_ROOT/packages-installed"; }
setup_sandbox() { :; }
pull_images() { return 1; }
main
''', 1)
        self.assertEqual((self.root / 'target/deploy/docker/.env').read_text(),
                         'BETTER_AUTH_SECRET=fixture\nSUPERCHECK_VERSION=1.3.6\n')
        self.assertFalse((self.root / 'packages-installed').exists())

    def test_rustfs_configuration_without_its_volume_still_blocks_minio_upgrade(self):
        output = self.run_shell(r'''uname() { [[ "$1" == -s ]] && echo Linux || echo x86_64; }
os_field() { [[ "$1" == ID ]] && echo ubuntu || echo 24.04; }
awk() { if [[ "$*" == *MemTotal* ]]; then echo 8000000; else cat >/dev/null; echo 20; fi; }
nproc() { echo 2; }
df() { echo placeholder; }
curl() { :; }
docker() { [[ "$*" == 'volume ls -q' ]] && echo supercheck_minio-data || true; }
echo S3_ENDPOINT=http://rustfs:9000 > "$COMPOSE_DIR/.env"
preflight
''', 1)
        self.assertIn('MinIO', output)

    def test_explicit_ignore_rejects_retained_minio_container(self):
        output = self.run_shell(r'''uname() { [[ "$1" == -s ]] && echo Linux || echo x86_64; }
os_field() { [[ "$1" == ID ]] && echo ubuntu || echo 24.04; }
awk() { if [[ "$*" == *MemTotal* ]]; then echo 8000000; else cat >/dev/null; echo 20; fi; }
nproc() { echo 2; }
df() { echo placeholder; }
curl() { :; }
docker() {
  case "$*" in
    'volume ls -q') echo supercheck_minio-data ;;
    *'ps -aq'*'label=com.docker.compose.service=minio'*) echo retained-minio ;;
    *) return 0 ;;
  esac
}
IGNORE_MINIO=true
preflight
''', 1)
        self.assertIn("Remove the old project's MinIO container", output)

    def test_explicit_ignore_fails_closed_when_container_query_fails(self):
        output = self.run_shell(r'''uname() { [[ "$1" == -s ]] && echo Linux || echo x86_64; }
os_field() { [[ "$1" == ID ]] && echo ubuntu || echo 24.04; }
awk() { if [[ "$*" == *MemTotal* ]]; then echo 8000000; else cat >/dev/null; echo 20; fi; }
nproc() { echo 2; }
df() { echo placeholder; }
curl() { :; }
docker() {
  case "$*" in
    'volume ls -q') echo supercheck_minio-data ;;
    *'ps -aq'*'label=com.docker.compose.service=minio'*) return 1 ;;
    *) return 0 ;;
  esac
}
IGNORE_MINIO=true
preflight
''', 1)
        self.assertIn("Cannot verify whether", output)

    def test_explicit_fresh_storage_preserves_secrets_and_creates_missing_keys(self):
        self.run_shell(r'''cat > "$COMPOSE_DIR/.env" <<'EOF'
BETTER_AUTH_SECRET=fixture
POSTGRES_PASSWORD=database-fixture
ENCRYPTION_KEY=encryption-fixture
S3_ENDPOINT=http://minio:9000
AWS_ACCESS_KEY_ID=existing-key
AWS_SECRET_ACCESS_KEY=
EOF
IGNORE_MINIO=true
apply_fresh_storage_config
''')
        env = (self.root / 'compose/.env').read_text()
        for line in ['BETTER_AUTH_SECRET=fixture', 'POSTGRES_PASSWORD=database-fixture',
                     'ENCRYPTION_KEY=encryption-fixture', 'AWS_ACCESS_KEY_ID=existing-key',
                     'S3_ENDPOINT=http://rustfs:9000']:
            self.assertIn(line, env)
        self.assertRegex(env, r'AWS_SECRET_ACCESS_KEY=[0-9a-f]{64}\n')
        backups = list((self.root / 'compose').glob('.env.bak-*'))
        self.assertEqual(len(backups), 1)
        self.assertIn('S3_ENDPOINT=http://minio:9000', backups[0].read_text())
        self.assertEqual(backups[0].stat().st_mode & 0o777, 0o600)

    def test_fresh_storage_requires_explicit_flag_and_preserves_external_origins(self):
        for endpoint, ignore in [('http://minio:9000', 'false'), ('https://external.example.com', 'true')]:
            original = f'BETTER_AUTH_SECRET=fixture\nS3_ENDPOINT={endpoint}\n'
            (self.root / 'compose').mkdir(exist_ok=True)
            (self.root / 'compose/.env').write_text(original)
            self.run_shell(f'IGNORE_MINIO={ignore}\napply_fresh_storage_config\n')
            self.assertEqual((self.root / 'compose/.env').read_text(), original)

    def test_private_backup_permissions_for_new_and_existing_files(self):
        self.run_shell(r'''umask 022
file="$TEST_ROOT/backup.sql"
install -m 600 /dev/null "$file"
echo fixture > "$file"
chmod 644 "$file"
install -m 600 /dev/null "$file"
echo fixture > "$file"
''')
        self.assertEqual((self.root / 'backup.sql').stat().st_mode & 0o777, 0o600)


    def _git_checkout(self, version='1.4.0', tags=('1.4.0',)):
        """A clone like the installer's: origin with release tags, target checked out at a tag."""
        git = ['git', '-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main',
               '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', '-c', 'core.hooksPath=/dev/null']
        origin = self.root / 'origin'
        (origin / 'deploy/docker').mkdir(parents=True)
        subprocess.run(git + ['init', '-q', str(origin)], check=True)
        for tag in tags:
            (origin / 'deploy/docker/docker-compose.yml').write_text(
                f'image: ghcr.io/supercheck-io/supercheck/app:${{SUPERCHECK_VERSION:-{tag}}}\n')
            subprocess.run(git + ['-C', str(origin), 'add', '-A'], check=True)
            subprocess.run(git + ['-C', str(origin), 'commit', '-qm', tag], check=True)
            subprocess.run(git + ['-C', str(origin), 'tag', f'v{tag}'], check=True)
        target = self.root / 'target'
        subprocess.run(git + ['init', '-q', str(target)], check=True)
        subprocess.run(git + ['-C', str(target), 'remote', 'add', 'origin', f'file://{origin}'], check=True)
        subprocess.run(git + ['-C', str(target), 'fetch', '-q', '--depth', '1', 'origin',
                              f'refs/tags/v{version}:refs/tags/v{version}'], check=True)
        subprocess.run(git + ['-C', str(target), 'checkout', '-q', '--detach', f'refs/tags/v{version}'], check=True)
        (target / 'deploy/docker/.env').write_text(
            f'DB_PASSWORD=x\nREDIS_PASSWORD=x\nBETTER_AUTH_SECRET=fixture\nSUPERCHECK_VERSION={version}\n')
        return target

    def test_upgrade_checks_out_the_release_and_keeps_env(self):
        target = self._git_checkout('1.4.0', ('1.4.0', '1.5.0'))
        out = self.run_shell('COMPOSE_DIR="$TEST_ROOT/target/deploy/docker"\nVERSION=1.5.0\n'
                             'upgrade_preflight\nupgrade_source\n')
        self.assertIn('1.4.0 → 1.5.0', out)
        compose = target / 'deploy/docker/docker-compose.yml'
        self.assertIn('SUPERCHECK_VERSION:-1.5.0', compose.read_text())
        self.assertIn('BETTER_AUTH_SECRET=fixture', (target / 'deploy/docker/.env').read_text())
        backups = list((target / 'deploy/docker').glob('.env.bak-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].stat().st_mode & 0o777, 0o600)

    def test_upgrade_refuses_local_changes_and_downgrades(self):
        target = self._git_checkout('1.5.0', ('1.4.0', '1.5.0'))
        body = 'COMPOSE_DIR="$TEST_ROOT/target/deploy/docker"\nVERSION={}\nupgrade_preflight\n'
        self.assertIn('downgrading to 1.4.0 is not supported', self.run_shell(body.format('1.4.0'), 1))
        (target / 'deploy/docker/docker-compose.yml').write_text('edited\n')
        out = self.run_shell(body.format('1.5.0'), 1)
        self.assertIn('changed locally', out)
        self.assertIn('deploy/docker/docker-compose.yml', out)

    def test_upgrade_fails_early_when_a_required_secret_is_missing(self):
        target = self._git_checkout('1.4.0', ('1.4.0', '1.5.0'))
        env = target / 'deploy/docker/.env'
        env.write_text(env.read_text().replace('REDIS_PASSWORD=x\n', ''))
        out = self.run_shell('COMPOSE_DIR="$TEST_ROOT/target/deploy/docker"\nVERSION=1.5.0\nupgrade_preflight\n', 1)
        self.assertIn('REDIS_PASSWORD is missing', out)
        self.assertIn('never generate a new one', out)

    def test_upgrade_needs_an_existing_install(self):
        self.assertIn('No existing installation', self.run_shell('VERSION=1.5.0\nupgrade_preflight\n', 1))

    def test_version_flag_on_existing_install_points_to_upgrade(self):
        out = self.run_shell(r'''INSTALL_DIR="$TEST_ROOT/target"
COMPOSE_DIR=""
mkdir -p "$INSTALL_DIR/deploy/docker"
touch "$INSTALL_DIR/deploy/docker/init-secrets.sh"
printf '%s\n' BETTER_AUTH_SECRET=fixture SUPERCHECK_VERSION=1.3.6 > "$INSTALL_DIR/deploy/docker/.env"
MODE=local
VERSION_SET=true
VERSION=1.4.0
preflight() { :; }
install_prerequisites() { touch "$TEST_ROOT/packages-installed"; }
main
''', 1)
        self.assertIn('install.sh --upgrade --version 1.4.0', out)
        self.assertFalse((self.root / 'packages-installed').exists())

    def test_version_flag_for_an_older_release_points_to_restore(self):
        out = self.run_shell(r'''INSTALL_DIR="$TEST_ROOT/target"
COMPOSE_DIR=""
mkdir -p "$INSTALL_DIR/deploy/docker"
touch "$INSTALL_DIR/deploy/docker/init-secrets.sh"
printf '%s\n' BETTER_AUTH_SECRET=fixture SUPERCHECK_VERSION=1.5.0 > "$INSTALL_DIR/deploy/docker/.env"
MODE=local
VERSION_SET=true
VERSION=1.4.0
preflight() { :; }
main
''', 1)
        self.assertIn('going back to 1.4.0 is not supported', out)
        self.assertIn('backup.sh --restore', out)
        self.assertNotIn('--upgrade --version', out)

    def test_upgrade_remembers_the_previous_release(self):
        self._git_checkout('1.4.0', ('1.4.0', '1.5.0'))
        out = self.run_shell('COMPOSE_DIR="$TEST_ROOT/target/deploy/docker"\nVERSION=1.5.0\n'
                             'upgrade_preflight\necho "from=$UPGRADE_FROM"\n')
        self.assertIn('from=1.4.0', out)

    def test_old_release_images_are_removed_and_failures_ignored(self):
        out = self.run_shell(r'''k3s() { echo "k3s $*" >>"$TEST_ROOT/calls"; return 1; }
docker() { echo "docker $*" >>"$TEST_ROOT/calls"; return 1; }
remove_release_images 1.4.0
echo "status=$?"
cat "$TEST_ROOT/calls"
''')
        self.assertIn('k3s ctr -n k8s.io images rm ghcr.io/supercheck-io/supercheck/worker:1.4.0', out)
        self.assertIn('docker image rm ghcr.io/supercheck-io/supercheck/app:1.4.0 ghcr.io/supercheck-io/supercheck/worker:1.4.0', out)
        self.assertIn('status=0', out)

    def test_version_accepts_only_stable_releases(self):
        for version in ['1.5.0-rc1', '1.4.1-canary.6', '1.4']:
            result = subprocess.run(['bash', str(DEPLOY / 'install.sh'), '--version', version, '--dry-run'],
                                    text=True, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 2, version)
            self.assertIn('not a stable release number', result.stderr)

    def test_upgrade_rejects_configuration_flags(self):
        for flag in (['--local'], ['--domain', 'app.example.com']):
            result = subprocess.run(['bash', str(DEPLOY / 'install.sh'), '--upgrade', *flag],
                                    text=True, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn('--upgrade keeps the existing configuration', result.stderr)

    def _backup_fixture(self, docker_script):
        install = self.root / 'install'
        install.mkdir()
        script = (DEPLOY / 'backup.sh').read_text().replace('$EUID', '$INSTALL_TEST_EUID')
        (install / 'backup.sh').write_text(script)
        (install / 'docker-compose.yml').write_text(
            'image: ghcr.io/supercheck-io/supercheck/app:${SUPERCHECK_VERSION:-1.4.0}\n')
        (install / '.env').write_text('BETTER_AUTH_SECRET=fixture\n')
        binaries = self.root / 'bin'
        binaries.mkdir()
        (binaries / 'docker').write_text('#!/usr/bin/env bash\necho "$*" >> "$TEST_ROOT/docker.log"\n' + docker_script)
        (binaries / 'docker').chmod(0o755)

    def _run_backup(self, *args):
        env = {**os.environ, 'TEST_ROOT': str(self.root), 'INSTALL_TEST_EUID': '0',
               'PATH': f'{self.root / "bin"}:{os.environ["PATH"]}'}
        # A new session has no controlling terminal, like a cron job or CI.
        return subprocess.run(['bash', str(self.root / 'install/backup.sh'), *args], env=env, text=True,
                              capture_output=True, timeout=20, start_new_session=True)

    def test_backup_restarts_stopped_services_when_archiving_fails(self):
        self._backup_fixture(r'''case "$*" in
  'compose config') echo 'name: "acme"' ;;
  'compose ps -aq postgres'|'compose ps --status running -q postgres') echo pg-id ;;
  'inspect'*) echo postgres:18.6 ;;
  'compose ps --status running --services') printf '%s\n' app worker postgres redis rustfs ;;
  'compose exec'*) echo dump-bytes ;;
  'volume ls'*) [[ "$*" == *'project=acme'* && "$*" == *'volume=rustfs-data'* ]] && echo acme_rustfs-data ;;
  'run'*) exit 1 ;;
esac
exit 0
''')
        result = self._run_backup('--out', str(self.root / 'backups'))
        self.assertNotEqual(result.returncode, 0)
        log = (self.root / 'docker.log').read_text()
        self.assertIn('compose stop app worker rustfs', log)
        self.assertIn('compose start app worker rustfs', log)
        self.assertIn('acme_rustfs-data:/data:ro', log)
        dumps = list((self.root / 'backups').glob('*/database.dump'))
        self.assertEqual(len(dumps), 1)
        self.assertEqual(dumps[0].parent.stat().st_mode & 0o777, 0o700)

    def test_restore_needs_confirmation_and_a_matching_release(self):
        self._backup_fixture(r'''case "$*" in
  'compose config') echo 'name: supercheck' ;;
  'compose ps -aq postgres') echo pg-id ;;
  'inspect'*) echo postgres:18.6 ;;
  'volume ls'*) [[ "$*" == *'volume=rustfs-data'* ]] && echo supercheck_rustfs-data ;;
esac
exit 0
''')
        backup = self.root / 'backup'
        backup.mkdir()
        (backup / 'database.dump').write_text('x')
        (backup / 'rustfs-data.tar.gz').write_text('x')
        (backup / 'manifest').write_text('release=1.4.0\n')
        result = self._run_backup('--restore', str(backup))
        self.assertEqual(result.returncode, 1)
        self.assertIn('--yes', result.stderr)
        (backup / 'manifest').write_text('release=1.3.6\n')
        result = self._run_backup('--restore', str(backup), '--yes')
        self.assertEqual(result.returncode, 1)
        self.assertIn('taken on Supercheck 1.3.6', result.stderr)
        log = (self.root / 'docker.log').read_text()
        self.assertNotIn('compose stop', log)
        # Archives and the dump are checked before the confirmation prompt.
        self.assertIn('-tzf /backup/rustfs-data.tar.gz', log)
        self.assertIn('-l /backup/database.dump', log)

    def test_backup_fails_when_stopped_services_do_not_restart(self):
        self._backup_fixture(r'''case "$*" in
  'compose config') echo 'name: acme' ;;
  'compose ps -aq postgres'|'compose ps --status running -q postgres') echo pg-id ;;
  'inspect'*) echo postgres:18.6 ;;
  'compose ps --status running --services') printf '%s\n' app postgres ;;
  'compose exec'*) echo dump-bytes ;;
  'compose start'*) exit 1 ;;
  'volume ls'*) [[ "$*" == *'volume=rustfs-data'* ]] && echo acme_rustfs-data ;;
  'run'*) for a in "$@"; do [[ $a == *:/backup ]] && touch "${a%:/backup}/rustfs-data.tar.gz"; done ;;
esac
exit 0
''')
        (self.root / 'install/traefik-dns.env').write_text('CF_DNS_API_TOKEN=x\n')
        result = self._run_backup('--out', str(self.root / 'backups'))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('Could not start app', result.stderr)
        saved = list((self.root / 'backups').glob('*/traefik-dns.env'))
        self.assertEqual(len(saved), 1)
        self.assertEqual(saved[0].stat().st_mode & 0o777, 0o600)

    def test_restore_warns_about_a_missing_volume_and_explains_a_failure(self):
        self._backup_fixture(r'''case "$*" in
  'compose config') echo 'name: acme' ;;
  'compose ps -aq postgres') echo pg-id ;;
  'inspect'*) echo postgres:18.6 ;;
  'compose up'*) exit 1 ;;
  'volume ls'*) [[ "$*" == *'volume=rustfs-data'* ]] && echo acme_rustfs-data ;;
esac
exit 0
''')
        backup = self.root / 'backup'
        backup.mkdir()
        for name in ('database.dump', 'rustfs-data.tar.gz', 'traefik-letsencrypt.tar.gz', 'traefik-dns.env'):
            (backup / name).write_text('x')
        (backup / 'manifest').write_text('release=1.4.0\n')
        result = self._run_backup('--restore', str(backup), '--yes')
        self.assertEqual(result.returncode, 1)
        self.assertIn('no traefik-letsencrypt volume', result.stderr)
        self.assertIn('Restore failed part-way', result.stderr)
        restored = self.root / 'install/traefik-dns.env'
        self.assertEqual(restored.read_text(), 'x')
        self.assertEqual(restored.stat().st_mode & 0o777, 0o600)

    # Compose reads the project name from .env, so the stub does too.
    RESTORE_DOCKER = r'''project="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env | tail -n1)"; project="${project:-supercheck}"
echo "[$project] $*" >> "$TEST_ROOT/projects.log"
case "$*" in
  'compose config')
    for file in $(sed -n 's/^COMPOSE_FILE=//p' .env | tr : ' '); do [[ -f "$file" ]] || { echo "stat $file: no such file" >&2; exit 1; }; done
    printf 'name: %s\n    host_ip: %s\n' "$project" "$(sed -n 's/^DB_BIND_ADDR=//p' .env | tail -n1)"
    sed -n 's/^DB_USER=/      POSTGRES_USER: /p' .env ;;
  'compose ps -aq postgres') echo pg-id ;;
  'compose ps --status running -q postgres') [[ -e "$TEST_ROOT/postgres-stopped" ]] || echo pg-id ;;
  'inspect'*Config.Env*) sed -n 's/^DB_USER=/POSTGRES_USER=/p' .env ;;
  'inspect'*) echo postgres:18.6 ;;
  'exec pg-id psql -U scuser '*) exit 2 ;;
  'volume ls'*) [[ "$*" == *"project=$project"*'volume=rustfs-data'* ]] && echo "${project}_rustfs-data" ;;
  'run'*' 10.77.0.10::'*) echo 'cannot assign requested address' >&2; exit 125 ;;
  'compose up'*postgres) [[ ! -e "$TEST_ROOT/postgres-fails" ]] || exit 1 ;;
esac
exit 0
'''

    def _restore_fixture(self, env, backup_env):
        self._backup_fixture(self.RESTORE_DOCKER)
        (self.root / 'install/.env').write_text(env)
        backup = self.root / 'backup'
        backup.mkdir()
        for name in ('database.dump', 'rustfs-data.tar.gz'):
            (backup / name).write_text('x')
        (backup / 'manifest').write_text('release=1.4.0\nproject=old\n')
        (backup / 'env').write_text(backup_env)
        return backup

    def test_restore_keeps_this_servers_project_addresses_and_ports(self):
        backup = self._restore_fixture(
            'BETTER_AUTH_SECRET=new\nCOMPOSE_PROJECT_NAME=fresh\nDB_BIND_ADDR=10.0.0.7\nAPP_HOST_PORT=1\n',
            'BETTER_AUTH_SECRET=old\nCOMPOSE_PROJECT_NAME=old\nDB_BIND_ADDR=10.77.0.10\nREDIS_BIND_ADDR = 10.77.0.10\n'
            'export RUSTFS_BIND_ADDR=10.77.0.10\nDB_HOST_PORT=15499\nAPP_HOST_PORT=2\nAPP_DOMAIN=app.example.com')
        (self.root / 'postgres-fails').touch()
        for attempt in ('fails part-way', 'repeated'):
            with self.subTest(attempt=attempt):
                result = self._run_backup('--restore', str(backup), '--yes')
                self.assertEqual(result.returncode, 1 if attempt == 'fails part-way' else 0, result.stderr)
                env = self.root / 'install/.env'
                self.assertEqual(sorted(env.read_text().splitlines()), [
                    'APP_DOMAIN=app.example.com', 'APP_HOST_PORT=1', 'BETTER_AUTH_SECRET=old',
                    'COMPOSE_PROJECT_NAME=fresh', 'DB_BIND_ADDR=10.0.0.7'])
                self.assertEqual(env.stat().st_mode & 0o777, 0o600)
                # The person restoring sees which settings were not taken from the backup.
                self.assertIn('DB_BIND_ADDR', result.stdout)
                self.assertIn('10.77.0.10', result.stdout)
                (self.root / 'postgres-fails').unlink(missing_ok=True)
        # Every step, before and after .env is replaced, runs in the project whose volumes were restored.
        calls = (self.root / 'projects.log').read_text().splitlines()
        self.assertTrue(all(call.startswith('[fresh] ') for call in calls), calls)
        self.assertTrue(any('fresh_rustfs-data:/data' in call for call in calls))

    def test_restore_pins_the_default_project_name(self):
        backup = self._restore_fixture('BETTER_AUTH_SECRET=new\n', 'BETTER_AUTH_SECRET=old\nCOMPOSE_PROJECT_NAME=docker\n')
        result = self._run_backup('--restore', str(backup), '--yes')
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = (self.root / 'projects.log').read_text().splitlines()
        self.assertTrue(all(call.startswith('[supercheck] ') for call in calls), calls)

    def _assert_restore_refused(self, env, backup_env, message):
        backup = self._restore_fixture(env, backup_env)
        result = self._run_backup('--restore', str(backup), '--yes')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(message, result.stderr)
        self.assertEqual((self.root / 'install/.env').read_text(), env)
        log = (self.root / 'docker.log').read_text()
        for change in ('compose stop', 'compose up', 'create', 'compose exec', 'find /data'):
            self.assertNotIn(change, log)

    def test_restore_changes_nothing_when_an_address_is_not_on_this_server(self):
        self._assert_restore_refused('BETTER_AUTH_SECRET=new\nDB_BIND_ADDR=10.77.0.10\n', 'BETTER_AUTH_SECRET=old\n', '10.77.0.10')

    def test_restore_changes_nothing_when_a_compose_file_is_missing(self):
        self._assert_restore_refused('BETTER_AUTH_SECRET=new\n', 'COMPOSE_FILE=docker-compose.yml:my-override.yml\n', 'my-override.yml')

    def test_restore_changes_nothing_when_the_database_user_does_not_exist(self):
        self._assert_restore_refused('BETTER_AUTH_SECRET=new\nDB_USER=postgres\n', 'BETTER_AUTH_SECRET=old\nDB_USER=scuser\n',
                                     'createuser --superuser -U postgres scuser')

    def test_restore_does_not_call_the_database_user_missing_when_postgres_is_stopped(self):
        # As after a restore that failed part-way.
        (self.root / 'postgres-stopped').touch()
        self._assert_restore_refused('BETTER_AUTH_SECRET=new\nDB_USER=postgres\n', 'BETTER_AUTH_SECRET=old\nDB_USER=scuser\n',
                                     'sudo docker compose up -d --wait postgres')

    def test_restore_knows_every_setting_that_describes_the_server(self):
        settings = re.search(r"^HOST_SETTINGS='(.+)'$", (DEPLOY / 'backup.sh').read_text(), re.M).group(1)
        names = {'COMPOSE_PROJECT_NAME'}
        for file in ('docker-compose.yml', 'docker-compose-secure.yml'):
            names |= set(re.findall(r'\$\{(\w+_(?:BIND_ADDR|HOST_PORT)|KUBECONFIG_FILE)', (DEPLOY / file).read_text()))
        self.assertEqual(len(names), 9)
        for name in names:
            with self.subTest(name=name):
                self.assertEqual(subprocess.run(['grep', '-qE', settings], input=f'{name}=x\n', text=True).returncode, 0)

    def test_restore_creates_optional_volumes_only_after_every_check(self):
        backup = self._restore_fixture('BETTER_AUTH_SECRET=new\nDB_BIND_ADDR=10.77.0.10\n', 'BETTER_AUTH_SECRET=old\n')
        (backup / 'private-agent-state.tar.gz').write_text('x')
        self.assertEqual(self._run_backup('--restore', str(backup), '--yes').returncode, 1)
        self.assertNotIn('create private-agent', (self.root / 'docker.log').read_text())

    def test_prompts_need_only_a_readable_tty_not_a_tty_stdout(self):
        out = self.run_shell(r'''ASSUME_YES=false; IS_TTY=false
tty_readable() { return 0; }
detect_can_prompt; echo "A=$CAN_PROMPT"
tty_readable() { return 1; }
detect_can_prompt; echo "B=$CAN_PROMPT"
ASSUME_YES=true; tty_readable() { return 0; }
detect_can_prompt; echo "C=$CAN_PROMPT"
''')
        self.assertIn('A=true', out)
        self.assertIn('B=false', out)
        self.assertIn('C=false', out)

    def test_no_terminal_error_suggests_flags(self):
        source = (DEPLOY / 'install.sh').read_text()
        self.assertIn('Pass --local, or --domain <host> --email <address>, or use --yes', source)

    def test_disk_check_uses_docker_root_dir(self):
        out = self.run_shell(r'''mkdir -p "$TEST_ROOT/docker"
docker() { [[ "$*" == "info -f {{.DockerRootDir}}" ]] && echo "$TEST_ROOT/docker/lib/missing" || true; }
echo "P=$(docker_data_path)"
docker() { return 1; }
echo "F=$(docker_data_path)"
''')
        self.assertIn('P=%s/docker\n' % self.root, out)
        self.assertIn('F=/\n', out)

    def test_preflight_measures_the_docker_data_path(self):
        self.run_shell(r'''uname() { [[ "$1" == -s ]] && echo Linux || echo x86_64; }
os_field() { [[ "$1" == ID ]] && echo ubuntu || echo 24.04; }
awk() { if [[ "$*" == *MemTotal* ]]; then echo 8000000; else cat >/dev/null; echo 20; fi; }
nproc() { echo 2; }
docker_data_path() { echo /srv/dockerdata; }
df() { echo "$*" > "$TEST_ROOT/df-args"; echo x; }
curl() { :; }
docker() { :; }
preflight
''')
        self.assertEqual((self.root / 'df-args').read_text().strip(), '-Pk /srv/dockerdata')

    def test_preflight_checks_only_the_servers_this_run_downloads_from(self):
        def checked(installed, blocked='none', code=0):
            hosts = self.root / 'hosts'
            hosts.write_text('')
            out = self.run_shell(r'''uname() { [[ "$1" == -s ]] && echo Linux || echo x86_64; }
os_field() { [[ "$1" == ID ]] && echo ubuntu || echo 24.04; }
df() { printf 'header\nfs 0 0 99999999\n'; }
docker() { return 1; }
docker_ready() { %s; }
command() { if [[ "$*" == "-v k3s" ]]; then %s; else builtin command "$@"; fi; }
curl() { echo "${*: -1}" >> "$TEST_ROOT/hosts"; [[ "${*: -1}" != "https://%s" ]]; }
preflight
''' % (installed, installed, blocked), code=code)
            return hosts.read_text().replace('https://', '').split(), out

        always = ['github.com', 'ghcr.io', 'registry-1.docker.io']
        self.assertEqual(checked('false')[0], always + ['get.k3s.io', 'download.docker.com'])
        self.assertEqual(checked('true')[0], always)
        # PostgreSQL, Redis and Traefik come from Docker Hub: without it the install cannot finish.
        self.assertIn('Cannot reach: registry-1.docker.io.', checked('true', 'registry-1.docker.io', code=1)[1])

    def test_dns_mismatch_warns_and_matching_does_not(self):
        out = self.run_shell(r'''resolve_a() { echo 203.0.113.9; }
public_ip() { echo 198.51.100.1; }
check_dns_target app.example.com
resolve_a() { echo 198.51.100.1; }
check_dns_target app.example.com
public_ip() { return 1; }
check_dns_target app.example.com
''')
        self.assertEqual(out.count('Let\'s Encrypt will fail'), 1)
        self.assertIn('203.0.113.9', out)

    def test_dns_check_survives_a_domain_without_an_a_record(self):
        out = self.run_shell(r'''set -Eeuo pipefail
getent() { return 2; }
public_ip() { echo 198.51.100.1; }
check_dns_target v6only.example.com
echo survived
''')
        self.assertIn('survived', out)

    def test_ufw_warns_only_when_active_and_web_ports_blocked(self):
        blocked = 'Status: active\n22/tcp ALLOW Anywhere\n'
        allowed = 'Status: active\n80/tcp ALLOW Anywhere\n443/tcp ALLOW Anywhere\n'
        body = "ufw() {{ printf '{}'; }}\ncheck_ufw\n"
        self.assertIn('ufw', self.run_shell(body.format(blocked)))
        self.assertNotIn('ufw', self.run_shell(body.format(allowed)))
        self.assertNotIn('ufw', self.run_shell("ufw() { echo 'Status: inactive'; }\ncheck_ufw\n"))

    def test_ufw_accepts_lists_ranges_profiles_and_allow_default(self):
        body = "ufw() {{ if [[ $1 == app ]]; then printf 'Profile: Nginx Full\\nPorts:\\n  80,443/tcp\\n'; else printf '{}'; fi; }}\ncheck_ufw\n"
        for status in (
            'Status: active\nDefault: deny (incoming)\n80,443/tcp ALLOW IN Anywhere\n',
            'Status: active\nDefault: deny (incoming)\n1:1000/tcp ALLOW IN Anywhere\n',
            'Status: active\nDefault: deny (incoming)\nNginx Full ALLOW IN Anywhere\nNginx Full (v6) ALLOW IN Anywhere (v6)\n',
            'Status: active\nDefault: allow (incoming), allow (outgoing)\n',
        ):
            self.assertNotIn('ufw is active', self.run_shell(body.format(status)), status)
        self.assertNotIn('ufw is active', self.run_shell(body.format('Status: active\nDefault: deny (incoming)\n80/tcp (v6) on eth0 ALLOW IN Anywhere (v6)\nNginx Full on eth0 ALLOW IN Anywhere\n')))
        out = self.run_shell(body.format('Status: active\nDefault: deny (incoming)\n443/tcp ALLOW IN Anywhere\n80/tcp DENY IN Anywhere\n80/udp ALLOW IN Anywhere\n80/tcp ALLOW OUT Anywhere (out)\n1000:2000/tcp ALLOW IN Anywhere\n'))
        self.assertIn('port 80 is not allowed', out)
        self.assertNotIn('port 443', out)
        # First match wins over the default; source-restricted rules do not open the port publicly;
        # a group-wide /udp suffix covers every port in the list.
        for status in (
            'Status: active\nDefault: allow (incoming)\n80/tcp DENY IN Anywhere\n',
            'Status: active\nDefault: deny (incoming)\nAnywhere ALLOW IN 203.0.113.0/24\n80/tcp ALLOW IN 198.51.100.7\n',
            'Status: active\nDefault: deny (incoming)\n80,443/udp ALLOW IN Anywhere\n',
            'Status: active\nDefault: deny (incoming)\n80/tcp DENY IN Anywhere\n80/tcp ALLOW IN Anywhere\n',
        ):
            self.assertIn('port 80 is not allowed', self.run_shell(body.format(status)), status)
        self.assertNotIn('port 80 is not', self.run_shell(body.format('Status: active\nDefault: deny (incoming)\n80/tcp DENY IN 203.0.113.9\n80/tcp ALLOW IN Anywhere # web\n')))

    def test_ufw_real_padded_output_ipv4_only_and_singular_port_profile(self):
        # Real `ufw status verbose` pads the To and Action columns.
        verbose = ('Status: active\nDefault: deny (incoming), allow (outgoing), deny (routed)\n\n'
                   'To                         Action      From\n--                         ------      ----\n'
                   '22/tcp                     ALLOW IN    Anywhere\n'
                   '80/tcp                     ALLOW IN    Anywhere\n'
                   '443/tcp                    ALLOW IN    Anywhere\n'
                   '80/tcp (v6)                ALLOW IN    Anywhere (v6)\n')
        body = "ufw() {{ if [[ $1 == app ]]; then printf 'Profile: Apache\\nTitle: Web Server\\nPort: 80/tcp\\n'; else printf '{}'; fi; }}\ncheck_ufw\n"
        self.assertNotIn('ufw is active', self.run_shell(body.format(verbose)))
        padded_deny = 'Status: active\nDefault: allow (incoming)\n80/tcp                     DENY IN     Anywhere\n'
        self.assertIn('port 80 is not allowed', self.run_shell(body.format(padded_deny)))
        v6_only = 'Status: active\nDefault: deny (incoming)\n80,443/tcp (v6)            ALLOW IN    Anywhere (v6)\n'
        out = self.run_shell(body.format(v6_only))
        self.assertIn('port 80 is not allowed', out)
        self.assertIn('port 443 is not allowed', out)
        apache = 'Status: active\nDefault: deny (incoming)\nApache                     ALLOW IN    Anywhere\n443                        ALLOW IN    Anywhere\n'
        self.assertNotIn('ufw is active', self.run_shell(body.format(apache)))

    def test_ufw_survives_unknown_profiles_under_set_e(self):
        out = self.run_shell(r'''set -Eeuo pipefail
ufw() { if [[ $1 == app ]]; then echo 'ERROR: Could not find a profile matching' >&2; return 1; fi
  printf 'Status: active\nDefault: deny (incoming)\nOld App ALLOW IN Anywhere\nfe80::1 80/tcp ALLOW IN Anywhere\n'; }
check_ufw
echo survived
''')
        self.assertIn('survived', out)
        self.assertIn('port 443 is not allowed', out)

    def _check_worker(self, code, *, reachable=False, host_reachable=True, ufw='inactive', workers='abc123',
                      container_config=None):
        """Run `setup-k3s.sh --check-worker` with stubbed docker, ufw and curl."""
        (self.root / 'setup.sh').write_text(
            (DEPLOY / 'setup-k3s.sh').read_text().replace('$EUID', '$INSTALL_TEST_EUID'))
        config = 'clusters:\n  - name: supercheck-k3s\n    cluster:\n      server: https://10.0.0.5:6443\n'
        (self.root / 'worker.kubeconfig').write_text(config)
        (self.root / 'container.kubeconfig').write_text(container_config or config)
        binaries = self.root / 'bin'
        binaries.mkdir(exist_ok=True)
        stubs = {
            'docker': rf"""case "$*" in
  'ps -q'*'volume=/run/secrets/supercheck-kubeconfig'*) printf '%s' '{workers}' ;;
  'inspect'*Mounts*) echo "$TEST_ROOT/worker.kubeconfig" ;;
  'inspect'*Networks*) echo net-id ;;
  'inspect'*) echo /acme-worker-1 ;;
  'network inspect'*net-id*) printf '%s\n' 192.168.80.0/20 fd00:1::/64 ;;
  'exec'*cat*) cat "$TEST_ROOT/container.kubeconfig" ;;
  'exec'*curl*https://10.0.0.5:6443*) exit {0 if reachable else 28} ;;
  *) echo "unexpected docker $*" >&2; exit 99 ;;
esac
""",
            'ufw': f"echo 'Status: {ufw}'\n[[ $1 == status ]] || touch \"$TEST_ROOT/firewall-changed\"\n",
            'curl': f'exit {0 if host_reachable else 7}\n',
            'uname': '[[ "$1" == -s ]] && echo Linux || echo x86_64\n',
        }
        for name, body in stubs.items():
            (binaries / name).write_text('#!/usr/bin/env bash\n' + body)
            (binaries / name).chmod(0o755)
        output = self.run_shell('PATH="$TEST_ROOT/bin:$PATH" bash "$TEST_ROOT/setup.sh" --check-worker\n', code)
        self.assertNotIn('unexpected docker', output)
        self.assertFalse((self.root / 'firewall-changed').exists())
        return output

    def test_blocked_worker_gets_the_exact_ufw_command_for_its_network(self):
        output = self._check_worker(1, ufw='active')
        self.assertIn('acme-worker-1 cannot reach', output)
        self.assertIn('sudo ufw allow from 192.168.80.0/20 to any port 6443 proto tcp\n', output)
        self.assertNotIn('fd00:1::', output)

    def test_blocked_worker_without_ufw_names_the_port_and_network(self):
        output = self._check_worker(1)
        self.assertIn('acme-worker-1 cannot reach', output)
        self.assertNotIn('ufw allow', output)
        self.assertIn('6443', output)
        self.assertIn('192.168.80.0/20', output)

    def test_unreachable_k3s_is_not_blamed_on_the_firewall(self):
        output = self._check_worker(1, host_reachable=False, ufw='active')
        self.assertNotIn('ufw allow', output)
        self.assertIn('systemctl status k3s', output)

    def test_reachable_worker_passes_even_with_ufw_active(self):
        self.assertIn('acme-worker-1 can reach', self._check_worker(0, reachable=True, ufw='active'))

    def test_worker_with_a_replaced_kubeconfig_is_told_to_restart(self):
        # A bind-mounted file keeps its old content in a running container after setup-k3s.sh replaces it.
        output = self._check_worker(1, reachable=True, container_config='      server: https://10.0.0.4:6443\n')
        self.assertIn('sudo docker restart acme-worker-1', output)

    def test_worker_check_needs_a_running_worker(self):
        self.assertIn('No running worker', self._check_worker(1, workers=''))

    def _install_with_worker_check(self, check, code):
        (self.root / 'setup-k3s.sh').write_text(check)
        return self.run_shell(r'''touch "$TEST_ROOT/docker-compose.yml" "$TEST_ROOT/init-secrets.sh"
echo BETTER_AUTH_SECRET=fixture > "$TEST_ROOT/.env"
MODE=local
CAN_PROMPT=false
preflight() { :; }
check_ports() { :; }
docker_ready() { return 0; }
install_prerequisites() { :; }
setup_sandbox() { :; }
pull_images() { :; }
start_stack() { :; }
dc() {
  case "$*" in
    config) echo 'WORKER_IMAGE: worker:latest' ;;
    'ps --status running -q worker') echo worker-id ;;
  esac
}
curl() { echo '{"status":"ok"}'; }
main
''', code)

    def test_install_is_not_ready_when_the_worker_cannot_reach_the_sandbox(self):
        output = self._install_with_worker_check(
            '[[ "$1" == --check-worker ]] || exit 99\n'
            'echo "worker is blocked"\necho "  sudo ufw allow from 172.19.0.0/16"\nexit 1\n', 3)
        self.assertIn('worker is blocked', output)
        self.assertIn('sudo ufw allow from 172.19.0.0/16', output)
        self.assertIn('test runs cannot start', output)
        self.assertNotIn('is ready', output)

    def test_install_is_ready_when_the_worker_reaches_the_sandbox_or_the_release_has_no_check(self):
        for check in ('[[ "$1" == --check-worker ]] || exit 99\necho reachable\n', 'exit 64 # older release\n'):
            with self.subTest(check=check):
                self.assertIn('Supercheck is ready', self._install_with_worker_check(check, 0))

    def test_public_https_probe_warns_instead_of_failing(self):
        out = self.run_shell(r'''curl() { return 22; }
check_public_https app.example.com
''')
        self.assertIn('HTTPS', out)
        self.run_shell(r'''curl() { return 0; }
check_public_https app.example.com
''')


class BackupAndSecretsTests(unittest.TestCase):
    HERE = Path(__file__).resolve().parent

    def test_backup_covers_private_agent_state_and_stops_traefik(self):
        script = (self.HERE / 'backup.sh').read_text()
        self.assertEqual(script.count('for name in rustfs-data traefik-letsencrypt private-agent-state; do'), 2)
        self.assertIn('DATA_SERVICES=(app worker monitor-control private-agent rustfs traefik)', script)

    def test_generate_secret_refuses_to_write_a_blank_secret(self):
        script = (self.HERE / 'init-secrets.sh').read_text()
        func = script[script.index('generate_secret() {'):]
        func = func[:func.index('\n}\n') + 3]
        ok = subprocess.run(['bash', '-c', func + 'generate_secret 16'], capture_output=True, text=True)
        self.assertEqual(ok.returncode, 0)
        self.assertRegex(ok.stdout, r'^[0-9a-f]{32}$')
        broken = subprocess.run(['bash', '-c', func + 'openssl() { return 1; }; od() { :; }; generate_secret 16'],
                                capture_output=True, text=True)
        self.assertNotEqual(broken.returncode, 0)
        self.assertEqual(broken.stdout, '')


if __name__ == '__main__':
    unittest.main()
