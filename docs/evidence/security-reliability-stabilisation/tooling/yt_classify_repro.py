"""Reproduce the job code chosen by app.api.ingest_v1.fetch_youtube_transcript for each network failure class.
No YouTube traffic: requests.Session.send is patched to raise. Usage: python yt_classify_repro.py"""
import json, socket, sys
from unittest import mock
import requests
sys.path.insert(0, r"D:\Accion-Project\integration")
from app.api.ingest_v1 import fetch_youtube_transcript, _JobFailed
URL = "https://www.youtube.com/watch?v=bSrm9RXwBaI"
cases = {"ConnectionError (DNS/refused)": requests.exceptions.ConnectionError("x"),
         "ReadTimeout": requests.exceptions.ReadTimeout("x"), "ConnectTimeout": requests.exceptions.ConnectTimeout("x"),
         "ProxyError": requests.exceptions.ProxyError("x"), "SSLError": requests.exceptions.SSLError("x"),
         "ChunkedEncodingError": requests.exceptions.ChunkedEncodingError("x"),
         "raw socket.timeout": socket.timeout("x"), "raw ConnectionResetError": ConnectionResetError("x")}
out = {}
for label, exc in cases.items():
    def boom(*a, _e=exc, **k): raise _e
    with mock.patch("requests.Session.send", boom):
        try: fetch_youtube_transcript(URL); out[label] = "no error?"
        except _JobFailed as e: out[label] = e.code
print(json.dumps(out, indent=1))
