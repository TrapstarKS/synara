import hashlib
import hmac
import json
import logging
import os
import secrets
import sqlite3
import threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from planner import ACCOUNT, PAYMENT, PROMO, SCENARIO, ZONE
from store import Conflict, Store

LOG = logging.getLogger("tap.planner")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def native(path, cookie="", method="GET", body=None, extra=None):
    headers = {
        "Host": urlsplit(ORIGIN).netloc,
        "Origin": ORIGIN,
        "X-Forwarded-Proto": "https",
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    if cookie:
        headers["Cookie"] = cookie
    request = Request(
        UPSTREAM + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers=headers | (extra or {}),
        method=method,
    )
    with build_opener(NoRedirect).open(request, timeout=22) as result:
        raw = result.read(4_000_000)
        return json.loads(raw) if raw else {}


def owner(cookie):
    if not cookie:
        return False
    result = native("/api/auth/get-session", cookie)
    return bool(result and result.get("user", {}).get("id") == CONFIG["owner"])


def app(cookie, path, method="GET", data=None):
    return native(
        "/api/app/organizations/" + CONFIG["org"] + path, cookie, method, data
    )


def setup(cookie):
    with SETUP_LOCK:
        agent = CONFIG["agent"]
        internal = (
            ORIGIN + "/org/" + CONFIG["org"] + "/dm/agent/" + agent + "#assinaturas"
        )
        if STORE.setting("profile") != "agent-tab":
            own = next(
                item for item in app(cookie, "/agents")["agents"] if item["id"] == agent
            )
            instructions = own["instructions"].replace(ORIGIN + "/tap/", internal)
            instructions += "\nPara mostrar o painel, indique a aba Assinaturas desta conversa. Para explicar gaps e o limite, leia assessment. Ao reassinar, aguarde o valor realmente pago e a data mostrada no TAP."
            app(
                cookie,
                f"/agents/{agent}",
                "PATCH",
                {"role": "Assinaturas TAP", "instructions": instructions},
            )
            STORE.setting("profile", "agent-tab")
        servers = lambda: app(cookie, "/connectors/custom")["servers"]

        def find():
            return next(
                (
                    x
                    for x in servers()
                    if x.get("serverUrl") == ORIGIN + "/tap/mcp"
                    and x.get("ownerUserId") == CONFIG["owner"]
                ),
                None,
            )

        found = find()
        if not found:
            added = app(
                cookie,
                "/connectors/custom",
                "POST",
                {
                    "serverUrl": ORIGIN + "/tap/mcp",
                    "label": "Assinaturas TAP",
                    "personal": True,
                    "apiKey": TOKEN,
                },
            )
            if added.get("status") != "connected":
                raise ValueError("O workspace ainda não conectou as ferramentas.")
            found = added["server"]
        cid = found["id"]
        if STORE.setting("catalog") != "interface-2":
            app(cookie, f"/connectors/custom/{cid}/refresh", "POST", {})
            STORE.setting("catalog", "interface-2")
        found = next(x for x in servers() if x["id"] == cid)
        for other in found.get("agentIds", []):
            if other != agent:
                app(cookie, f"/connectors/{cid}/agents/{other}", "DELETE")
        found = next(x for x in servers() if x["id"] == cid)
        if found.get("agentIds") != [agent]:
            raise ValueError("Verifique o acesso pessoal do Gestor TAP ao conector.")
        tools = {t["name"]: t for t in found["tools"]}
        if set(tools) != set(TOOLS):
            raise ValueError("O workspace ainda não descobriu as duas ferramentas TAP.")
        app(
            cookie,
            f"/connectors/custom/{cid}/tools",
            "PUT",
            {
                "label": "Assinaturas TAP",
                "tools": [
                    {
                        "name": k,
                        "access": "approval"
                        if tools[k]["sensitive"]
                        else ("read" if k == "tap_consultar" else "write"),
                        "label": "Consultar planejamento"
                        if k == "tap_consultar"
                        else "Registrar no painel",
                        "confirmed": True,
                    }
                    for k in TOOLS
                ],
            },
        )
        # Keep the financial agent independent of other commercial apps or devices.
        grants = app(cookie, f"/agents/{agent}/scopes")["scopes"]
        for other in {
            g["connectionId"]
            for g in grants
            if g.get("connectionId") and g["connectionId"] != cid
        }:
            app(cookie, f"/connectors/{other}/agents/{agent}", "DELETE")
        dm = app(cookie, "/dms", "POST", {"agentId": agent})["channelId"]
        STORE.setting("dm", dm)
        target = {
            "type": "conversation",
            "channelId": dm,
            "threadId": None,
            "forUserId": CONFIG["owner"],
            "reminder": True,
        }
        routines = {
            r["name"]: r
            for r in app(cookie, "/routines")["routines"]
            if r["agentId"] == agent
        }
        hooks = {}

        def add(key, name, message):
            r = routines.get(name)
            prompt = (
                message
                + " "
                + ORIGIN
                + "/org/"
                + CONFIG["org"]
                + "/dm/agent/"
                + agent
                + "#assinaturas/planejamento"
            )
            if not r:
                r = app(
                    cookie,
                    "/routines",
                    "POST",
                    {
                        "agentId": agent,
                        "name": name,
                        "target": {"type": "dm"},
                        "trigger": {"type": "webhook", "methods": ["POST"]},
                        "prompt": prompt,
                    },
                )
            if r.get("target") != target or r.get("prompt") != prompt:
                r = app(
                    cookie,
                    "/routines/" + r["id"],
                    "PATCH",
                    {"target": target, "prompt": prompt},
                )
            if not r["target"].get("reminder") or r["target"].get("channelId") != dm:
                raise ValueError(
                    "O workspace não confirmou a entrega direta na conversa privada."
                )
            url = app(cookie, "/routines/" + r["id"] + "/hook")["url"]
            parts = urlsplit(url)
            if (
                parts.netloc != urlsplit(ORIGIN).netloc
                or parts.scheme != "https"
                or not parts.path.startswith("/")
            ):
                raise ValueError("A rotina retornou um endereço inesperado.")
            hooks[key] = {
                "path": parts.path + ("?" + parts.query if parts.query else ""),
                "routine": r["id"],
            }

        add(
            "default",
            "TAP · Avisos de assinaturas",
            "Há uma ação pendente nas assinaturas TAP. Consulte a conta, a data e o motivo no painel.",
        )
        texts = {
            2: "A renovação automática está prevista para daqui a dois dias. Confira a data e o valor no TAP.",
            1: "A renovação automática está prevista para amanhã. Confira manualmente a oferta antes de decidir sobre a troca.",
            0: "A renovação está prevista para hoje. Há risco de cobrança. Confira o resultado e registre no painel.",
        }
        for key, row in list(STORE.view()["accounts"].items())[:5]:
            label = row["name"]
            if row["status"] == "ativa":
                for offset, detail in texts.items():
                    add(
                        f"renew/{key}/{offset}",
                        f"TAP · {key} · D-{offset}",
                        f"{label}: " + detail,
                    )
            if row.get("resubscribe"):
                add(
                    f"resub/{key}",
                    f"TAP · {key} · Reassinatura",
                    f"{label}: chegou a data planejada para reassinar. Confira antes se houve cobrança automática; depois informe o valor pago e a renovação mostrada pelo TAP.",
                )
            if row["status"] == "planejada":
                add(
                    f"signup/{key}",
                    f"TAP · {key} · Contratação",
                    f"{label}: chegou a data de contratação que você marcou. Confira o cenário antes de assinar manualmente.",
                )
            if row["status"] == "ativa" and row["price"] is None:
                add(
                    f"price/{key}",
                    f"TAP · {key} · Valor pendente",
                    f"{label}: falta confirmar o preço do plano atual para calcular a cobrança e a economia.",
                )
        STORE.setting("hooks", json.dumps(hooks))
        STORE.setting("ready", "2")
        return {"ready": True}


def deliver(today, alerts):
    hooks = json.loads(STORE.setting("hooks") or "{}")
    for alert in alerts:
        bits = alert["id"].split("/")
        key = (
            "/".join([bits[0], bits[1], bits[-1]])
            if bits[0] == "renew"
            else "price/" + bits[1]
            if bits[0] == "issue" and bits[2] == "price"
            else "/".join(bits[:2])
        )
        route = hooks.get(key, hooks["default"])["path"]
        token = hashlib.sha256(
            (today + alert["id"] + alert["message"]).encode()
        ).hexdigest()
        result = native(
            route,
            method="POST",
            body={"data": today, "aviso": alert},
            extra={"Idempotency-Key": token},
        )
        if not result.get("ok"):
            raise ValueError("O workspace não confirmou a fila de avisos.")


def worker():
    while True:
        try:
            if STORE.setting("ready") == "2":
                STORE.dispatch(deliver, datetime.now(ZONE))
        except (OSError, ValueError, KeyError, sqlite3.Error) as exc:
            LOG.warning("Native reminder delivery pending (%s)", type(exc).__name__)
        WAIT.wait(45)


FIELD_TYPES = {}
for k in ACCOUNT | PAYMENT | PROMO | SCENARIO.keys() | {"receipt"}:
    FIELD_TYPES[k] = {
        "type": ["integer", "null"]
        if k
        in {
            "fixed",
            "anchor",
            "amount",
            "baseline",
            "price",
            "regular",
            "cheaper",
            "resubFixed",
            "resubPrice",
            "limit",
            "monthOffset",
        }
        else ["string", "null"]
    }
CMD = {
    "type": "object",
    "required": ["operation", "revision", "kind", "id", "fields"],
    "additionalProperties": False,
    "properties": {
        "operation": {
            "type": "string",
            "description": "Chave estável e única para essa mudança; reutilize ao repetir.",
        },
        "revision": {"type": "integer"},
        "kind": {"enum": ["accounts", "promos", "payments", "scenario", "resubscribe"]},
        "id": {"type": "string"},
        "fields": {
            "type": "object",
            "additionalProperties": False,
            "properties": FIELD_TYPES,
        },
    },
}
TOOLS = {
    "tap_consultar": (
        "Consulte contas, histórico, próximos passos, alarmes, cobertura e finanças TAP. Em finance.byMonth, paid soma pagamentos, realSavings compara valores confirmados e promoValue estima o valor dos dias de acesso ao preço de referência. Use assessment.rotation para comparar cobertura, lacunas e sobreposições. calendar.intervals contém a renovação projetada da conta reassinada. future contém as sugestões para novas contas. Datas ISO, fim exclusivo, moeda em centavos.",
        {"type": "object", "properties": {}, "additionalProperties": False},
    ),
    "tap_registrar": (
        "Registre no painel um fato confirmado pela pessoa. accounts: name, identifier, start, plan, price, original, renewal, changed, serviceUntil, status (ativa/planejada/encerrada/pausada), cycle (mensal/fixo/desconhecido), fixed, anchor, eligibility (confirmada/desconhecida/indisponível), signup, expires (fim do serviço informado), resubscribe (data planejada de reassinatura), resubPrice, resubCycle, resubFixed. Para confirmar uma reassinatura já paga, use kind resubscribe, id da conta, fields date,amount,receipt (id interno novo do lançamento),renewal (data mostrada pelo TAP ou null) e, opcionalmente, plan e baseline (custo pelo mesmo acesso sem a estratégia). Isso atualiza conta e pagamento juntos. Se foi só intenção, use accounts. promos: account,start,end exclusivo. payments: account,date,amount,baseline opcional comparável,note. scenario id default: regular,cheaper,cycle,fixed,limit (1–12),monthOffset (0 este mês, 1 próximo, 2 seguinte). assessment compara o limite a uma conta adicional, lista gaps e separa serviço de promoção. Datas completas ISO, dinheiro em centavos. Apenas os campos alterados. Nenhuma ferramenta acessa o provedor TAP.",
        CMD,
    ),
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, code, value, mime="application/json; charset=utf-8"):
        raw = (
            value
            if isinstance(value, bytes)
            else json.dumps(value, ensure_ascii=False).encode()
        )
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'self' https://synara.traphub.xyz; base-uri 'none'; object-src 'none'; form-action 'self'",
        )
        self.end_headers()
        if raw:
            self.wfile.write(raw)

    def run(self, post):
        try:
            path = urlsplit(self.path).path
            data = None
            if post:
                n = int(self.headers.get("Content-Length", 0))
                if n > 65536 or n < 0:
                    return self.send(413, {})
                data = json.loads(self.rfile.read(n) or b"{}")
                if not isinstance(data, dict):
                    raise ValueError("Objeto JSON esperado.")
            if path == "/tap/mcp":
                if not hmac.compare_digest(
                    self.headers.get("Authorization", ""), "Bearer " + TOKEN
                ):
                    return self.send(
                        401, {"error": "Credencial do conector necessária."}
                    )
                if not post:
                    return self.send(405, {})
                return self.mcp(data)
            if not post and path in ("/tap/agent-tab.js", "/tap/agent-tab.css"):
                asset = Path(__file__).parent / path.split("/")[-1]
                return self.send(
                    200,
                    asset.read_bytes(),
                    "text/javascript; charset=utf-8"
                    if path.endswith(".js")
                    else "text/css; charset=utf-8",
                )
            if path not in (
                "/tap/",
                "/tap/app.js",
                "/tap/app.css",
                "/tap/state",
                "/tap/scope",
                "/tap/change",
                "/tap/setup",
            ):
                return self.send(404, {})
            cookie = self.headers.get("Cookie", "")
            if not owner(cookie):
                return self.send(
                    403,
                    b"Entre em bots.traphub.xyz com sua conta de proprietario e volte ao painel.",
                    "text/plain; charset=utf-8",
                )
            if post and self.headers.get("Origin") != ORIGIN:
                return self.send(403, {})
            if not post and path in ("/tap/", "/tap/app.js", "/tap/app.css"):
                fn, mime = {
                    "/tap/": ("index.html", "text/html"),
                    "/tap/app.js": ("app.js", "text/javascript"),
                    "/tap/app.css": ("app.css", "text/css"),
                }[path]
                return self.send(
                    200,
                    (Path(__file__).parent / fn).read_bytes(),
                    mime + "; charset=utf-8",
                )
            if not post and path == "/tap/scope":
                prefix = "/org/" + CONFIG["org"]
                routes = [prefix + "/dm/agent/" + CONFIG["agent"]]
                dm = STORE.setting("dm")
                if dm:
                    routes.append(prefix + "/c/" + dm)
                return self.send(200, {"routes": routes})
            if not post and path == "/tap/state":
                return self.send(
                    200,
                    STORE.view()
                    | {
                        "ready": STORE.setting("ready") == "2"
                        and STORE.setting("catalog") == "interface-2",
                        "agentUrl": ORIGIN
                        + "/org/"
                        + CONFIG["org"]
                        + "/dm/agent/"
                        + CONFIG["agent"],
                    },
                )
            if post and path == "/tap/change":
                return self.send(200, {"revision": STORE.change(data, "Painel")})
            if post and path == "/tap/setup":
                return self.send(200, setup(cookie))
            return self.send(405, {})
        except Conflict as exc:
            self.send(409, {"error": str(exc)})
        except (ValueError, TypeError, KeyError) as exc:
            self.send(400, {"error": str(exc)[:180]})
        except HTTPError as exc:
            try:
                raw = json.load(exc)
                tag = raw.get("code") or raw.get("error", {}).get("code")
            except (ValueError, AttributeError, TypeError):
                tag = None
            LOG.warning(
                "Workspace request failed %s %s %s",
                exc.code,
                str(tag)[:64],
                urlsplit(exc.url).path.split("/")[-1]
                if "/api/app/" in exc.url
                else "native",
            )
            self.send(
                424,
                {
                    "error": f"O agentes.chat respondeu HTTP {exc.code}"
                    + (f" ({tag})" if isinstance(tag, str) and len(tag) < 80 else "")
                },
            )
        except (URLError, OSError):
            self.send(503, {"error": "O workspace está indisponível. Tente novamente."})

    def mcp(self, data):
        method = data.get("method")
        ident = data.get("id")
        if ident is None:
            return self.send(202, b"")
        reply = {"jsonrpc": "2.0", "id": ident}
        if method == "initialize":
            version = data.get("params", {}).get("protocolVersion", "2025-03-26")
            result = {
                "protocolVersion": version
                if version in ("2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25")
                else "2025-03-26",
                "serverInfo": {"name": "tap-planner", "version": "1.0.0"},
                "capabilities": {"tools": {}},
            }
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {
                "tools": [
                    {
                        "name": k,
                        "description": v[0],
                        "inputSchema": v[1],
                        "annotations": {
                            "readOnlyHint": k == "tap_consultar",
                            "destructiveHint": False,
                            "openWorldHint": False,
                            "idempotentHint": True,
                        },
                    }
                    for k, v in TOOLS.items()
                ]
            }
        elif method == "tools/call":
            params = data.get("params", {})
            name = params.get("name")
            try:
                if STORE.setting("ready") not in ("1", "2"):
                    raise ValueError("A integração pessoal ainda não está pronta.")
                if name == "tap_consultar":
                    view = STORE.view()
                    view["history"] = view["history"][:25]
                elif name == "tap_registrar":
                    view = {
                        "revision": STORE.change(
                            params.get("arguments", {}), "Gestor TAP"
                        )
                    }
                else:
                    raise ValueError("Ferramenta desconhecida.")
                result = {
                    "content": [
                        {"type": "text", "text": json.dumps(view, ensure_ascii=False)}
                    ]
                }
            except (ValueError, TypeError, KeyError) as exc:
                result = {
                    "isError": True,
                    "content": [{"type": "text", "text": str(exc)[:240]}],
                }
        else:
            return self.send(
                200,
                reply | {"error": {"code": -32601, "message": "Método desconhecido"}},
            )
        return self.send(200, reply | {"result": result})

    def do_POST(self):
        self.run(True)

    def do_GET(self):
        self.run(False)


if __name__ == "__main__":
    CONFIG = json.loads(Path(os.environ["TAP_CONFIG"]).read_text())
    ORIGIN = CONFIG["origin"].rstrip("/")
    UPSTREAM = CONFIG["upstream"].rstrip("/")
    STORE = Store(os.environ["TAP_DB"])
    TOKEN = STORE.setting("token") or STORE.setting("token", secrets.token_urlsafe(48))
    SETUP_LOCK = threading.Lock()
    WAIT = threading.Event()
    threading.Thread(target=worker, daemon=True).start()
    ThreadingHTTPServer(("127.0.0.1", CONFIG["port"]), Handler).serve_forever()
