import os
from pathlib import Path
import subprocess
import sys
import textwrap
import unittest


class CentralEntrypointTests(unittest.TestCase):
    def test_root_import_without_shop_dependencies_or_filesystem_writes(self):
        script = textwrap.dedent("""
            import asyncio
            import importlib.abc
            import json
            import os
            import sys

            class CentralOnly(importlib.abc.MetaPathFinder):
                def find_spec(self, fullname, path=None, target=None):
                    if fullname in {'dotenv', 'requests', 'app.offline_auth', 'app.auth',
                                    'app.database', 'app.models', 'app.paths'}:
                        raise AssertionError('Shop dependency imported: ' + fullname)

            def no_writes(event, args):
                if event == 'open' and args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT):
                    raise AssertionError('Import writes a file: ' + str(args[0]))
                if event == 'os.mkdir':
                    raise AssertionError('Import creates a directory: ' + str(args[0]))

            sys.meta_path.insert(0, CentralOnly())
            sys.addaudithook(no_writes)
            import main

            async def health():
                messages = []
                async def receive():
                    return {'type': 'http.request', 'body': b'', 'more_body': False}
                async def send(message):
                    messages.append(message)
                await main.app({'type': 'http', 'asgi': {'version': '3.0'},
                                'http_version': '1.1', 'scheme': 'http', 'method': 'GET',
                                'path': '/api/central/health', 'raw_path': b'/api/central/health',
                                'query_string': b'', 'headers': [],
                                'client': ('127.0.0.1', 1), 'server': ('test', 80)}, receive, send)
                assert messages[0]['status'] == 200, messages
                body = b''.join(message.get('body', b'') for message in messages)
                assert json.loads(body)['status'] == 'ok', body
                print('CENTRAL_ROOT_IMPORT_AND_HTTP_HEALTH_OK no_shop_dependencies no_file_writes')
            asyncio.run(health())
        """)
        env = {**os.environ, "CENTRAL_DATABASE_URL": "sqlite:///:memory:",
               "PYTHONDONTWRITEBYTECODE": "1", "CENTRAL_ADMIN_EMAIL": "",
               "CENTRAL_ADMIN_PASSWORD": ""}
        result = subprocess.run([sys.executable, "-c", script],
                                cwd=Path(__file__).resolve().parents[1], env=env,
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("CENTRAL_ROOT_IMPORT_AND_HTTP_HEALTH_OK", result.stdout)


if __name__ == "__main__":
    unittest.main()
