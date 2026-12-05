"""Task 8 — TCP fault-injection proxy for MongoDB (scratchpad; never touches the real service).

Listens on 127.0.0.1:27018 and forwards to 127.0.0.1:27017. A tiny HTTP control endpoint on 127.0.0.1:27019:
  GET /down -> closes every open connection and refuses new ones (MongoDB "unavailable" for the app)
  GET /up   -> accepts and forwards again
  GET /state
Only the frontend started by start-verify-mongoproxy.ps1 connects through it.
"""
import asyncio

UPSTREAM = ("127.0.0.1", 27017)
state = {"up": True}
conns: set[asyncio.StreamWriter] = set()


async def pipe(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (ConnectionError, OSError):
        pass
    finally:
        try:
            writer.close()
        except Exception:  # noqa: BLE001
            pass


async def handle_client(cr, cw):
    if not state["up"]:
        cw.close()
        return
    try:
        ur, uw = await asyncio.open_connection(*UPSTREAM)
    except OSError:
        cw.close()
        return
    conns.update({cw, uw})
    await asyncio.gather(pipe(cr, uw), pipe(ur, cw))
    conns.difference_update({cw, uw})


async def handle_control(r, w):
    line = (await r.readline()).decode(errors="replace")
    path = line.split(" ")[1] if " " in line else "/"
    if path == "/down":
        state["up"] = False
        for c in list(conns):
            try:
                c.close()
            except Exception:  # noqa: BLE001
                pass
        conns.clear()
    elif path == "/up":
        state["up"] = True
    body = f'{{"up": {str(state["up"]).lower()}}}'
    w.write(f"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n{body}".encode())
    await w.drain()
    w.close()


async def main():
    s1 = await asyncio.start_server(handle_client, "127.0.0.1", 27018)
    s2 = await asyncio.start_server(handle_control, "127.0.0.1", 27019)
    print("mongo fault proxy listening on 27018 (control 27019)", flush=True)
    async with s1, s2:
        await asyncio.gather(s1.serve_forever(), s2.serve_forever())


asyncio.run(main())
