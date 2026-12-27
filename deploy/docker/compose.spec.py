"""Rendered Compose routing regressions; run via validate.sh for placeholder env."""
import json
import os
import re
from pathlib import Path
import subprocess
import unittest

DEPLOY = Path(__file__).resolve().parent


class ComposeTests(unittest.TestCase):
    def test_bundled_redis_preserves_queue_data(self):
        for file in ('docker-compose.yml', 'docker-compose-local.yml'):
            with self.subTest(file=file):
                result = subprocess.run(
                    ['docker', 'compose', '--env-file', '/dev/null', '-f', file,
                     'config', '--format', 'json'],
                    cwd=DEPLOY, text=True, capture_output=True, check=True, timeout=30)
                redis = json.loads(result.stdout)['services']['redis']
                command = ' '.join(redis['command'])
                self.assertNotIn('rm -rf', command)
                self.assertIn('--appendonly yes', command)
                self.assertIn('--appendfsync everysec', command)
                self.assertIn('--maxmemory-policy noeviction', command)
                maximum = int(re.search(r'--maxmemory (\d+)mb', command).group(1)) * 1024 * 1024
                limit = int(redis['deploy']['resources']['limits']['memory'])
                self.assertGreaterEqual(limit, maximum * 1.5, 'Redis needs overhead and AOF rewrite memory beyond maxmemory')
                self.assertTrue(any(volume['target'] == '/data' and volume['type'] == 'volume'
                                    for volume in redis['volumes']))

    def test_worker_queue_roles_are_forwarded_without_changing_self_hosted_defaults(self):
        for file in ('docker-compose.yml', 'docker-compose-local.yml',
                     'docker-compose-external.yml', 'docker-compose-secure.yml',
                     'docker-compose-worker.yml'):
            for queues in ('', 'monitor'):
                with self.subTest(file=file, queues=queues):
                    env = {key: value for key, value in os.environ.items()
                           if key not in ('COMPOSE_PROFILES', 'WORKER_QUEUES')}
                    env['WORKER_QUEUES'] = queues
                    result = subprocess.run(
                        ['docker', 'compose', '--env-file', '/dev/null', '-f', file,
                         'config', '--format', 'json'],
                        cwd=DEPLOY, env=env, text=True,
                        capture_output=True, check=True, timeout=30)
                    worker = json.loads(result.stdout)['services']['worker']
                    self.assertEqual(worker['environment']['WORKER_QUEUES'], queues)

    def test_cancelled_queued_recovery_flag_is_forwarded_and_off_by_default(self):
        for file in ('docker-compose.yml', 'docker-compose-local.yml',
                     'docker-compose-external.yml', 'docker-compose-worker.yml'):
            with self.subTest(file=file):
                env = {key: value for key, value in os.environ.items()
                       if key not in ('COMPOSE_PROFILES', 'CANCELLED_QUEUED_RECOVERY_ENABLED')}
                result = subprocess.run(
                    ['docker', 'compose', '--env-file', '/dev/null', '-f', file,
                     'config', '--format', 'json'],
                    cwd=DEPLOY, env=env, text=True, capture_output=True, check=True, timeout=30)
                worker = json.loads(result.stdout)['services']['worker']
                self.assertEqual(worker['environment']['CANCELLED_QUEUED_RECOVERY_ENABLED'], 'false')

    def test_remote_worker_forwards_redis_tls_settings(self):
        for enabled, reject in (('', ''), ('true', 'false')):
            with self.subTest(enabled=enabled):
                env = {key: value for key, value in os.environ.items() if key != 'COMPOSE_PROFILES'}
                env.update(REDIS_TLS_ENABLED=enabled, REDIS_TLS_REJECT_UNAUTHORIZED=reject)
                result = subprocess.run(
                    ['docker', 'compose', '--env-file', '/dev/null', '-f', 'docker-compose-worker.yml',
                     'config', '--format', 'json'],
                    cwd=DEPLOY, env=env, text=True, capture_output=True, check=True, timeout=30)
                worker = json.loads(result.stdout)['services']['worker']['environment']
                self.assertEqual(worker.get('REDIS_TLS_ENABLED'), enabled or 'false')
                self.assertEqual(worker.get('REDIS_TLS_REJECT_UNAUTHORIZED'), reject or 'true')

    def test_monitor_control_receives_only_the_environment_it_reads(self):
        forbidden = ('BETTER_AUTH_SECRET', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID',
                     'REDIS_PASSWORD', 'REDIS_URL', 'OPENAI_API_KEY', 'GITHUB_CLIENT_SECRET')
        for file in ('docker-compose.yml', 'docker-compose-external.yml'):
            with self.subTest(file=file):
                env = {key: value for key, value in os.environ.items()
                       if key != 'COMPOSE_PROFILES'}
                env['ALLOW_INTERNAL_TARGETS'] = 'true'
                result = subprocess.run(
                    ['docker', 'compose', '--env-file', '/dev/null', '-f', file,
                     '--profile', 'monitor-control', 'config', '--format', 'json'],
                    cwd=DEPLOY, env=env, text=True, capture_output=True, check=True, timeout=30)
                service = json.loads(result.stdout)['services']['monitor-control']
                for key in forbidden:
                    self.assertNotIn(key, service['environment'])
                self.assertEqual(service['environment']['SRE_AUTOMATION_ENABLED'], 'false')
                # It sends alerts, so it applies the same internal-address rule as the worker.
                self.assertEqual(service['environment'].get('ALLOW_INTERNAL_TARGETS'), 'true')
                self.assertTrue(service['read_only'])
                self.assertEqual(service['cap_drop'], ['ALL'])

    def test_traefik_selects_shared_network_without_losing_private_agent_access(self):
        for file in ('docker-compose.yml', 'docker-compose-secure.yml'):
            for project in ('default', 'environment', 'cli'):
                for private_agent in (False, True):
                    with self.subTest(file=file, project=project, private_agent=private_agent):
                        env = {key: value for key, value in os.environ.items()
                               if key not in ('COMPOSE_PROJECT_NAME', 'COMPOSE_PROFILES')}
                        command = ['docker', 'compose', '--env-file', '/dev/null',
                                   '-f', file, '--profile', 'https']
                        if project != 'default':
                            env['COMPOSE_PROJECT_NAME'] = 'env-project'
                        if project == 'cli':
                            command += ['--project-name', 'cli-project']
                        if private_agent:
                            command += ['--profile', 'private-agent']
                        result = subprocess.run(command + ['config', '--format', 'json'],
                                                cwd=DEPLOY, env=env, text=True,
                                                capture_output=True, check=True, timeout=30)
                        config = json.loads(result.stdout)
                        expected_project = {'default': 'supercheck', 'environment': 'env-project',
                                            'cli': 'cli-project'}[project]
                        self.assertEqual(config['name'], expected_project)
                        services = config['services']
                        network = config['networks']['supercheck-network']['name']
                        self.assertEqual(services['app']['labels'].get('traefik.docker.network'), network)
                        self.assertIn('supercheck-network', services['app']['networks'])
                        self.assertIn('supercheck-network', services['traefik']['networks'])
                        self.assertIn('private-agent-network', services['app']['networks'])
                        if private_agent:
                            self.assertIn('private-agent-network', services['private-agent']['networks'])


    def test_local_services_publish_only_on_loopback_with_port_overrides(self):
        defaults = {'postgres': 5432, 'redis': 6379, 'rustfs': 9000}
        variables = {'postgres': 'DB_HOST_PORT', 'redis': 'REDIS_HOST_PORT',
                     'rustfs': 'RUSTFS_HOST_PORT'}
        for overridden in (False, True):
            with self.subTest(overridden=overridden):
                env = {key: value for key, value in os.environ.items()
                       if key not in (*variables.values(), 'COMPOSE_PROFILES')}
                expected = {name: port + (10000 if overridden else 0)
                            for name, port in defaults.items()}
                if overridden:
                    env.update({variables[name]: str(port)
                                for name, port in expected.items()})
                result = subprocess.run(
                    ['docker', 'compose', '--env-file', '/dev/null',
                     '-f', 'docker-compose-local.yml', 'config', '--format', 'json'],
                    cwd=DEPLOY, env=env, text=True,
                    capture_output=True, check=True, timeout=30)
                services = json.loads(result.stdout)['services']
                for name, port in expected.items():
                    with self.subTest(service=name):
                        published = services[name]['ports']
                        self.assertEqual(len(published), 1)
                        self.assertEqual(published[0]['host_ip'], '127.0.0.1')
                        self.assertEqual(int(published[0]['published']), port)
                        self.assertEqual(published[0]['target'], defaults[name])
                        self.assertEqual(published[0]['protocol'], 'tcp')


    def test_every_service_limits_its_container_logs(self):
        for file in sorted(path.name for path in DEPLOY.glob('docker-compose*.yml')):
            # The lab file only runs on top of the main stack.
            files = ['-f', 'docker-compose.yml', '-f', file] if 'aisre-lab' in file else ['-f', file]
            result = subprocess.run(
                ['docker', 'compose', '--env-file', '/dev/null', '--profile', '*', *files,
                 'config', '--format', 'json'],
                cwd=DEPLOY, text=True, capture_output=True, check=True, timeout=30,
                env={**os.environ, 'APP_DOMAIN': 'app.example.com', 'ACME_EMAIL': 'ops@example.com'})
            services = json.loads(result.stdout)['services']
            self.assertTrue(services)
            for name, service in services.items():
                with self.subTest(file=file, service=name):
                    self.assertEqual(service.get('logging'), {
                        'driver': 'json-file', 'options': {'max-size': '10m', 'max-file': '5'}})

    def test_only_the_app_receives_the_phone_call_settings(self):
        names = ('TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER')
        for file in ('docker-compose.yml', 'docker-compose-local.yml',
                     'docker-compose-external.yml', 'docker-compose-secure.yml'):
            for value in ('', 'placeholder'):
                with self.subTest(file=file, value=value):
                    env = {key: value_ for key, value_ in os.environ.items() if key != 'COMPOSE_PROFILES'}
                    env.update({name: value for name in names})
                    result = subprocess.run(
                        ['docker', 'compose', '--env-file', '/dev/null', '-f', file,
                         'config', '--format', 'json'],
                        cwd=DEPLOY, env=env, text=True, capture_output=True, check=True, timeout=30)
                    for service, config in json.loads(result.stdout)['services'].items():
                        environment = config.get('environment', {})
                        for name in names:
                            self.assertEqual(environment.get(name), value if service == 'app' else None, service)

    def test_bundled_app_and_rustfs_host_ports_can_move(self):
        env = {key: value for key, value in os.environ.items()
               if key not in ('APP_HOST_PORT', 'RUSTFS_HOST_PORT', 'APP_DOMAIN',
                              'NEXT_PUBLIC_APP_URL', 'APP_URL', 'BETTER_AUTH_URL', 'COMPOSE_PROFILES')}
        for app_port, rustfs_port in ((None, None), ('3201', '3209')):
            with self.subTest(app_port=app_port):
                run_env = dict(env)
                if app_port:
                    run_env.update(APP_HOST_PORT=app_port, RUSTFS_HOST_PORT=rustfs_port)
                result = subprocess.run(
                    ['docker', 'compose', '--env-file', '/dev/null', '-f', 'docker-compose.yml',
                     'config', '--format', 'json'],
                    cwd=DEPLOY, env=run_env, text=True, capture_output=True, check=True, timeout=30)
                services = json.loads(result.stdout)['services']
                app = services['app']
                self.assertEqual(int(app['ports'][0]['published']), int(app_port or 3000))
                self.assertEqual(app['ports'][0]['target'], 3000)
                self.assertEqual(int(services['rustfs']['ports'][0]['published']), int(rustfs_port or 9000))
                # The local URL follows the host port so sign-in redirects work.
                self.assertEqual(app['environment']['BETTER_AUTH_URL'],
                                 f"http://localhost:{app_port or 3000}")


if __name__ == '__main__':
    unittest.main()
