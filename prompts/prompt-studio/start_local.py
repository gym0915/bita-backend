# [INPUT]: 读取 prompts 目录、渲染器和本地 HTTP 请求。
# [OUTPUT]: 提供工作台静态页面、提示词、模块和合并 API。
# [POS]: 工作台的本地服务入口，渲染器负责校验与合并。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import http.client
import json
import sys

ROOT = Path(__file__).resolve().parent
PROMPTS_DIR = ROOT.parent
if str(PROMPTS_DIR) not in sys.path:
    sys.path.insert(0, str(PROMPTS_DIR))
import render_prompt

PROMPTS = {
    '/prompts/recipe-structuring-prompt-v1.2.0.md': PROMPTS_DIR / 'recipe-structuring-prompt-v1.2.0.md',
    '/prompts/food-image-nutrition-prompt-v1.3.2.md': PROMPTS_DIR / 'food-image-nutrition-prompt-v1.3.2.md',
    '/prompts/recipe-data-nutrition-prompt-v1.2.0.md': PROMPTS_DIR / 'recipe-data-nutrition-prompt-v1.2.0.md',
    '/prompts/food-edit-prompt-v1.1.2.md': PROMPTS_DIR / 'food-edit-prompt-v1.1.2.md',
}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def send_json(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def read_json_body(self):
        length = int(self.headers.get('Content-Length', '0'))
        raw = self.rfile.read(length) if length else b'{}'
        return json.loads(raw.decode('utf-8'))

    def do_GET(self):
        path = self.path.split('?', 1)[0]
        if path in PROMPTS:
            try:
                data = PROMPTS[path].read_bytes()
            except OSError:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header('Content-Type', 'text/markdown; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        elif path == '/api/modules':
            try:
                _, _, files = render_prompt.load_modules(PROMPTS_DIR)
                self.send_json(200, {'modules': files})
            except Exception as exc:
                self.send_json(500, {'error': str(exc)})
        elif path == '/api/prompts':
            try:
                items = []
                for key in render_prompt.TARGETS:
                    res = render_prompt.render_target(key, write=False)
                    out_path = render_prompt.TARGETS[key]['out']
                    disk_text = out_path.read_text(encoding='utf-8') if out_path.exists() else ''
                    items.append({
                        'key': key,
                        'name': res['name'],
                        'out': res['out'],
                        'refs': res['refs'],
                        'chars': len(disk_text),
                        'lines': len(disk_text.splitlines()),
                        'in_sync': disk_text == res['content'],
                        'content': disk_text,
                    })
                self.send_json(200, {'prompts': items})
            except Exception as exc:
                self.send_json(500, {'error': str(exc)})
        elif path == '/models':
            self.proxy()
        else:
            if path == '/':
                self.path = '/recipe_tool_deepseek_v26.html'
            super().do_GET()

    def do_POST(self):
        path = self.path.split('?', 1)[0]
        if path == '/chat/completions':
            self.proxy()
        elif path == '/api/modules/save':
            try:
                body = self.read_json_body()
                filename = str(body.get('filename', ''))
                content = body.get('content')
                _, _, modules = render_prompt.load_modules(PROMPTS_DIR)
                if filename not in {module['filename'] for module in modules} or not isinstance(content, str) or not content.strip():
                    self.send_json(400, {'error': '无效的文件名或空内容'})
                    return
                target = (PROMPTS_DIR / filename).resolve()
                if target.parent != PROMPTS_DIR.resolve() or not target.exists():
                    self.send_json(404, {'error': f'模块文件不存在：{filename}'})
                    return
                target.write_text(content, encoding='utf-8')
                _, _, files = render_prompt.load_modules(PROMPTS_DIR)
                saved = next((f for f in files if f['filename'] == filename), None)
                self.send_json(200, {'ok': True, 'module': saved})
            except Exception as exc:
                self.send_json(400, {'error': str(exc)})
        elif path == '/api/prompts/merge':
            try:
                body = self.read_json_body()
                target = body.get('target', 'all')
                keys = list(render_prompt.TARGETS.keys()) if target == 'all' else [target]
                save = body.get('save', False)
                if not isinstance(save, bool):
                    raise ValueError('save 必须为布尔值')
                results = [render_prompt.render_target(k, write=False) for k in keys]
                if save:
                    for result in results:
                        render_prompt.TARGETS[result['key']]['out'].write_text(result['content'], encoding='utf-8')
                self.send_json(200, {'ok': True, 'results': results})
            except Exception as exc:
                self.send_json(400, {'error': str(exc)})
        else:
            self.send_error(404)

    def proxy(self):
        connection = http.client.HTTPSConnection('api.deepseek.com', timeout=180)
        try:
            length = int(self.headers.get('Content-Length', '0'))
            body = self.rfile.read(length) if length else None
            headers = {k: self.headers[k] for k in ('Authorization', 'Content-Type') if k in self.headers}
            connection.request(self.command, self.path, body=body, headers=headers)
            response = connection.getresponse()
            self.send_response(response.status)
            for key, value in response.getheaders():
                if key.lower() not in ('transfer-encoding', 'connection', 'content-encoding', 'content-length'):
                    self.send_header(key, value)
            self.send_header('Connection', 'close')
            self.end_headers()
            while chunk := response.read1(16384):
                self.wfile.write(chunk)
                self.wfile.flush()
            self.close_connection = True
        except (OSError, http.client.HTTPException):
            try:
                self.send_error(502, 'Upstream connection failed')
            except OSError:
                pass
        finally:
            connection.close()


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=8788)
    port = parser.parse_args().port
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    print(f'有谱提示词工作台已启动：http://127.0.0.1:{port}', flush=True)
    server.serve_forever()
