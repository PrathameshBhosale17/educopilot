"""UI verification for Phase 1, Req 1.1–1.6, 4.2–5.4; P1–3,13–14.
Run against the local server with Ollama embeddings and chat enabled.
"""
from pathlib import Path
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect


def main():
    output = Path('artifacts')
    output.mkdir(exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='msedge', headless=True)
        page = browser.new_page(viewport={'width': 1440, 'height': 1000})
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto('http://127.0.0.1:8000')
        expect(page.locator('#qdrant-status')).to_contain_text('Connected')
        page.locator('#text').fill('A vector database stores embeddings and ranks chunks by similarity. Browser check '+uuid4().hex)
        expect(page.locator('#status')).to_contain_text('saved in Qdrant', timeout=120000)
        page.locator('#similarity-query').fill('How are embeddings stored?')
        expect(page.locator('#similarity-results .result-card').first).to_be_visible(timeout=120000)
        page.locator('#new-session').click()
        expect(page.locator('#memory-message')).to_contain_text('New isolated session')
        expect(page.locator('#send-chat')).to_be_enabled(timeout=120000)
        page.locator('#turn-form button').click()
        expect(page.locator('#history')).to_contain_text('What is retrieval-augmented generation?', timeout=150000)
        expect(page.locator('#memory-message')).to_contain_text('Reply from gemma3:1b')
        assert page.locator('#answer').count() == 0
        page.locator('#resolve').click()
        expect(page.locator('#resolved')).to_contain_text('Previous conversation')
        page.evaluate('window.scrollTo({top: 0, behavior: "instant"})')
        page.screenshot(path=str(output/'desktop.png'), full_page=True)
        page.set_viewport_size({'width': 390, 'height': 844})
        page.goto('http://127.0.0.1:8000')
        expect(page.locator('#qdrant-status')).to_contain_text('Connected')
        assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'Mobile horizontal overflow'
        page.screenshot(path=str(output/'mobile.png'), full_page=True)
        assert not errors, errors
        browser.close()
    print('Browser smoke passed: storage, live similarity, sessions, follow-ups, mobile width; no JS errors.')


if __name__ == '__main__':
    main()
