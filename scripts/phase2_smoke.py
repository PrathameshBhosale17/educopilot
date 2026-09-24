"""Live OKF upload/chat/export browser smoke with isolated local storage."""
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import httpx
import uvicorn
from playwright.sync_api import sync_playwright, expect

from app.core.config import Settings
from app.main import create_app
from app.services.okf import write_bundle, read_bundle


def main():
    concept = {'path': 'atlas.md', 'frontmatter': {'type': 'Reference', 'title': 'Atlas storage'},
               'body': 'Atlas stores documents in Qdrant.'}
    with tempfile.TemporaryDirectory() as directory:
        app = create_app(Settings(_env_file=None, storage_mode='local', qdrant_local_path=directory + '/qdrant'))
        server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=8019, log_level='error'))
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()
        try:
            for _ in range(60):
                try:
                    if httpx.get('http://127.0.0.1:8019/api/v1/foundation', trust_env=False).is_success:
                        break
                except httpx.HTTPError:
                    pass
                time.sleep(.25)
            with sync_playwright() as p:
                browser = p.chromium.launch(channel='msedge', headless=True)
                page = browser.new_page(viewport={'width': 1440, 'height': 1000})
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto('http://127.0.0.1:8019')
                page.locator('#file').set_input_files({'name': 'bundle.zip', 'mimeType': 'application/zip',
                                                     'buffer': write_bundle([concept])})
                expect(page.locator('#status')).to_contain_text('saved in Qdrant', timeout=60000)
                export_path = page.locator('#status a').get_attribute('href')
                exported = httpx.get('http://127.0.0.1:8019' + export_path, trust_env=False)
                assert read_bundle(exported.content, 'bundle.zip') == [concept]
                page.locator('#query').fill('Where does Atlas store documents?')
                expect(page.locator('#send-chat')).to_be_enabled(timeout=30000)
                page.locator('#send-chat').click()
                expect(page.locator('#history')).to_contain_text('Qdrant', timeout=25000)
                expect(page.locator('#history')).to_contain_text('Sources', timeout=25000)
                Path('artifacts').mkdir(exist_ok=True)
                page.screenshot(path='artifacts/phase2-desktop.png', full_page=True)
                page.set_viewport_size({'width': 390, 'height': 844})
                assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
                page.screenshot(path='artifacts/phase2-mobile.png', full_page=True)
                assert not errors, errors
                browser.close()
            print('Live phase 2 passed: OKF upload/export, real embeddings, hybrid retrieval, grounded Ollama reply, source display, mobile layout.')
        finally:
            server.should_exit = True
            thread.join(timeout=10)


if __name__ == '__main__':
    main()
