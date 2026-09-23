"""Live browser smoke: real Ollama embeddings, isolated local Qdrant storage."""
import io
import threading
import uvicorn
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import tempfile
import time
import zipfile

import httpx
from playwright.sync_api import sync_playwright, expect

with tempfile.TemporaryDirectory() as directory:
    from app.main import create_app
    from app.core.config import Settings
    app = create_app(Settings(_env_file=None, ollama_enabled=False, storage_mode='local', qdrant_local_path=directory+'/qdrant'))
    server = uvicorn.Server(uvicorn.Config(app, port=8018, log_level='error'))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(60):
            try:
                if httpx.get('http://127.0.0.1:8018/api/v1/foundation').is_success:
                    break
            except httpx.HTTPError:
                pass
            time.sleep(.25)
        with sync_playwright() as p:
            browser = p.chromium.launch(channel='msedge', headless=True)
            page = browser.new_page()
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto('http://127.0.0.1:8018/#storage')
            page.locator('#text').fill('Vector databases store semantic embeddings. Documents are split into chunks for retrieval. '*15)
            expect(page.locator("#status")).to_contain_text("saved in Qdrant", timeout=120000)
            expect(page.locator("#points details").first).to_be_attached()
            assert page.locator('#results article').count() > 1
            page.locator('.document-storage > summary').click()
            page.locator('#map').click(position={'x':20,'y':10})
            assert page.locator('#points details[open]').count() == 1
            word = io.BytesIO()
            with zipfile.ZipFile(word, 'w') as archive:
                archive.writestr('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Word document live embedding check.</w:t></w:r></w:p></w:body></w:document>')
            page.locator('#file').set_input_files({'name':'live.docx','mimeType':'application/vnd.openxmlformats-officedocument.wordprocessingml.document','buffer':word.getvalue()})
            expect(page.locator("#status")).to_contain_text("1 chunks saved", timeout=120000)
            assert page.locator('#results').inner_text().find('Word document live embedding check.') >= 0
            page.locator('#similarity-query').fill('Word document live embedding check.')
            expect(page.locator('#similarity-results .result-card').first).to_contain_text('live.docx', timeout=120000)
            expect(page.locator('#similarity-results .score').first).to_contain_text('1.0000')
            page.locator('#similarity-query').fill('Vector databases store semantic embeddings.')
            expect(page.locator('#similarity-results .result-card').first).to_contain_text('pasted-text.txt', timeout=120000)
            page.locator('#similarity-query').fill('')
            expect(page.locator('#similarity-panel')).to_be_hidden()
            page.locator('#similarity-query').fill('Word document live embedding check.')
            page.locator('#search').click()
            expect(page.locator('#similarity-results .result-card').first).to_contain_text('live.docx', timeout=120000)
            assert page.locator('#seed').count() == 0
            page.set_viewport_size({'width':390,'height':844})
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'Mobile horizontal overflow'
            page.reload()
            page.locator('.document-storage > summary').click()
            expect(page.locator("#points details").nth(1)).to_be_visible()
            assert not errors, errors
            print('PASS: pasted text, DOCX upload, real embeddings, Qdrant readback, heatmap, live similarity ranking, explicit search, clear query, mobile width and reload.')
            browser.close()
    finally:
        server.should_exit = True
        thread.join(timeout=130)
