"""Site Studio cards on Telegram: site-doctor fixes (plan phase 2), Google review replies and offer posts (phase 3),
monthly client reports (phase 4), seasonal blog posts (phase 5), social posting (phase 6).

Runs inside the Hermes gateway (registered with ctx.register_telegram_handler in __init__.py). Every 30 s it
asks Studio's backend (the dashboard module the gateway already loaded) for fixes the site doctor prepared
whose morning message has gone out, and sends one card per fix to the owner's chat with Publish live,
Preview first and Skip (plus Publish all when several sites have one). Presses run Studio's own publish path;
the backend refuses anything that changed after the card was sent. Only the owner, in that chat, on that very
message, can press. Plain text only (no parse mode), so site text can never be read as markup.
"""
from __future__ import annotations

import asyncio
import logging
import secrets
import sys
import threading
import time

log = logging.getLogger("site_studio.telegram")

_MOD = "hermes_dashboard_plugin_site-studio"
_POLL_S = 30
_FOLLOW_S = 10
_FOLLOW_MAX_S = 45 * 60
_state: dict = {"bot": None, "loop": None, "watcher": None}
_busy = threading.Lock()  # one press at a time changes a card's state


def _api():
    m = sys.modules.get(_MOD)
    return m if m is not None and hasattr(m, "fixcard_due") else None


def factory(native, adapter) -> None:
    """Wire the ss: buttons (and replies to a card being edited) ahead of the core catch-all, and start the card
    senders once per process."""
    from telegram.ext import CallbackQueryHandler, MessageHandler, filters
    native.add_handler(CallbackQueryHandler(_on_tap, pattern=r"^ss:"), group=-1)
    native.add_handler(MessageHandler(filters.TEXT & filters.REPLY & ~filters.COMMAND, _on_reply), group=-1)
    _state["bot"] = native.bot
    try:
        _state["loop"] = asyncio.get_running_loop()
    except RuntimeError:
        pass
    for key, target, name in (("watcher", _watch, "site-studio-fixcards"), ("gwatcher", _gwatch, "site-studio-google")):
        w = _state.get(key)
        if w is None or not w.is_alive():
            _state[key] = threading.Thread(target=target, name=name, daemon=True)
            _state[key].start()


# ---- sending ---------------------------------------------------------------------------------------------
def _run(coro, timeout: float = 30):
    loop = _state.get("loop")
    if loop is None or loop.is_closed():
        coro.close()
        raise RuntimeError("the gateway's event loop is not known yet")
    return asyncio.run_coroutine_threadsafe(coro, loop).result(timeout)


def _kb(rows):
    from telegram import InlineKeyboardButton, InlineKeyboardMarkup
    return InlineKeyboardMarkup([[InlineKeyboardButton(label, callback_data=data) for label, data in row] for row in rows])


def _host(url) -> str:
    return str(url or "the live site").replace("https://", "").replace("http://", "").rstrip("/")


def _card_text(info: dict) -> str:
    lines = [f"🔧 Fix ready: {info['name']}", "", info.get("summary") or "(no description)"]
    if info.get("problem"):
        lines += ["", info["problem"]]
        return "\n".join(lines)
    commits = info.get("commits") or []
    lines += ["", f"Goes live with it: “{commits[0]}”" if len(commits) == 1 else
              "Goes live with it (every saved change not live yet): " + ", ".join(f"“{c}”" for c in commits[:6])
              + (f" and {len(commits) - 6} more" if len(commits) > 6 else "")]
    lines += [f"Live site: {_host(info.get('liveUrl'))}", "",
              "Publish live builds a private preview, waits for GitHub's checks, then puts it live. "
              "If anything fails, the live site stays as it is."]
    return "\n".join(lines)


def _watch() -> None:
    while True:
        time.sleep(_POLL_S)
        try:
            _tick()
        except Exception:  # noqa: BLE001  (never take the gateway down; try again next round)
            log.warning("site-studio fix cards: send round failed", exc_info=True)


def _tick() -> None:
    api, bot = _api(), _state.get("bot")
    if api is None or bot is None or _state.get("loop") is None:
        return
    chat = api.fixcard_chat()
    if not chat:
        return
    infos = api.fixcard_due()
    sent = []
    for info in infos:
        cid = secrets.token_hex(4)
        markup = None if info.get("problem") else _kb([[("Publish live", f"ss:pl:{cid}"), ("Preview first", f"ss:pv:{cid}")],
                                                        [("Skip", f"ss:sk:{cid}")]])
        msg = _run(bot.send_message(chat_id=int(chat), text=_card_text(info), reply_markup=markup, disable_web_page_preview=True))
        if markup is not None:
            api.fixcard_save(cid, {"kind": "fix", "state": "open", "project": info["project"], "name": info["name"],
                                   "fix": info["fix"], "sha": info["sha"], "liveUrl": info.get("liveUrl"),
                                   "text": _card_text(info), "chat": str(chat), "msg": msg.message_id, "at": time.time()})
            sent.append(cid)
        log.info("site-studio fix card sent: project=%s actionable=%s", info["project"], markup is not None)
    if len(sent) >= 2:
        cid = secrets.token_hex(4)
        names = [api.fixcard_get(c)["name"] for c in sent]
        text = f"{len(sent)} sites have a fix ready: {', '.join(names)}. Publish all puts each one live the same way (preview, checks, then live)."
        msg = _run(bot.send_message(chat_id=int(chat), text=text, reply_markup=_kb([[(f"Publish all ({len(sent)})", f"ss:pa:{cid}")]])))
        api.fixcard_save(cid, {"kind": "all", "state": "open", "cards": sent, "text": text, "chat": str(chat),
                               "msg": msg.message_id, "at": time.time()})


# ---- presses ---------------------------------------------------------------------------------------------
async def _answer(q, text: str = "") -> None:
    try:
        await q.answer(text[:190] if text else None)
    except Exception:  # noqa: BLE001  (an old or already-answered tap)
        pass


async def _edit(bot, card: dict, text: str, markup=None) -> None:
    try:
        await bot.edit_message_text(chat_id=int(card["chat"]), message_id=int(card["msg"]), text=text[:4000],
                                    reply_markup=markup, disable_web_page_preview=True)
    except Exception:  # noqa: BLE001  ("message is not modified", deleted message…)
        log.debug("site-studio fix card edit failed", exc_info=True)


def _claim(api, cid: str, card: dict, state: str = "busy", ready: tuple = ("open",)) -> bool:
    with _busy:
        cur = api.fixcard_get(cid)
        if not cur or cur.get("state") not in ready:
            return False
        api.fixcard_save(cid, {**cur, "state": state})
        card.update(state=state)
        return True


async def _on_tap(update, context) -> None:
    from telegram.ext import ApplicationHandlerStop
    q = update.callback_query
    try:
        await _handle(q)
    except Exception:  # noqa: BLE001
        log.warning("site-studio fix card press failed", exc_info=True)
        await _answer(q, "Something went wrong; open Site Studio.")
    raise ApplicationHandlerStop  # ours: the core button handlers never see ss: presses


async def _handle(q) -> None:
    api = _api()
    _state["loop"] = asyncio.get_running_loop()
    parts = (q.data or "").split(":")
    if api is None or len(parts) != 3:
        await _answer(q, "Site Studio is not loaded in Hermes right now.")
        return
    verb, cid = parts[1], parts[2]
    card = api.fixcard_get(cid)
    if not card:
        await _answer(q, "This button has expired.")
        return
    msg = q.message
    if (str(getattr(q.from_user, "id", "")) != card["chat"] or msg is None or str(msg.chat_id) != card["chat"]
            or msg.message_id != card["msg"]):
        await _answer(q, "Only the owner can use these buttons.")
        return
    bot = q.get_bot()
    loop = asyncio.get_running_loop()
    if verb == "pa" and card.get("kind") == "all":
        if not _claim(api, cid, card, "done"):
            await _answer(q, "Already done.")
            return
        await _answer(q, "Publishing each site…")
        await _edit(bot, card, card["text"] + "\n\n⏳ Publishing each one; each card shows how it went.")
        for sub in card.get("cards") or []:
            c = api.fixcard_get(sub)
            if c and _claim(api, sub, c):
                await _start(api, bot, loop, sub, c, "live")
        return
    if card.get("kind") == "fix" and verb in ("pl", "pv", "sk"):
        if not _claim(api, cid, card):
            await _answer(q, "Already handled.")
            return
        if verb == "sk":
            ok = await loop.run_in_executor(None, api.fixcard_skip, card["project"], card["fix"])
            api.fixcard_save(cid, {**card, "state": "done"})
            await _answer(q, "Skipped.")
            await _edit(bot, card, card["text"] + ("\n\n⏭ Skipped: the note is hidden. The change stays saved on this PC; "
                                                    "Site Studio's Next card can still publish it." if ok else
                                                    "\n\nThis fix was already dealt with in Studio."))
            return
        await _answer(q, "Publishing…" if verb == "pl" else "Building a preview…")
        await _start(api, bot, loop, cid, card, "live" if verb == "pl" else "preview")
        return
    if card.get("kind") == "preview" and verb in ("gl", "nn"):
        if not _claim(api, cid, card):
            await _answer(q, "Already handled.")
            return
        if verb == "nn":
            api.fixcard_save(cid, {**card, "state": "done"})
            await _answer(q, "Left as a preview.")
            await _edit(bot, card, card["text"] + "\n\nLeft as a preview: Go live from Site Studio when you are ready.")
            return
        await _answer(q, "Going live…")
        try:
            jid = await loop.run_in_executor(None, api.fixcard_golive, card["project"], card["sha"])
        except Exception as e:  # noqa: BLE001
            api.fixcard_save(cid, {**card, "state": "done"})
            await _edit(bot, card, card["text"] + f"\n\n⚠ Not published: {getattr(e, 'detail', None) or e}")
            return
        await _edit(bot, card, card["text"] + "\n\n⏳ Going live…")
        _follow(api, cid, card, jid, "live")
        return
    if card.get("kind") in _GVERBS and verb in _GVERBS.get(card["kind"], ()):
        await _gpress(api, q, bot, loop, cid, card, verb)
        return
    await _answer(q, "This button has expired.")


async def _start(api, bot, loop, cid: str, card: dict, mode: str) -> None:
    try:
        jid = await loop.run_in_executor(None, api.fixcard_start, card["project"], card["fix"], card["sha"], mode)
    except Exception as e:  # noqa: BLE001  (HTTPException detail is written for the owner)
        api.fixcard_save(cid, {**card, "state": "done"})
        await _edit(bot, card, card["text"] + f"\n\n⚠ Not published: {getattr(e, 'detail', None) or e}")
        return
    await _edit(bot, card, card["text"] + ("\n\n⏳ Publishing live: preview, GitHub's checks, then live. Takes a few minutes."
                                           if mode == "live" else "\n\n⏳ Building a private preview. Takes a few minutes."))
    _follow(api, cid, card, jid, mode)


def _follow(api, cid: str, card: dict, jid: str, mode: str) -> None:
    """Watch the Studio job and put its outcome on the card (from a thread; edits go through the loop)."""
    def run():
        bot, end = _state["bot"], time.time() + _FOLLOW_MAX_S
        st = {"status": "running"}
        while time.time() < end:
            time.sleep(_FOLLOW_S)
            st = api.fixcard_job(jid)
            if st["status"] != "running":
                break
        res = st.get("result") or ""
        try:
            if st["status"] == "running":
                text, markup = card["text"] + "\n\nStill running after 45 minutes; Site Studio shows its progress.", None
            elif mode == "preview" and st["status"] == "done":
                pv = api.fixcard_preview(card["project"])
                if pv.get("state") == "open" and pv.get("deploy") == "READY" and pv.get("verify") in ("success", "none") and pv.get("sha"):
                    ncid = secrets.token_hex(4)
                    base = card["text"] + f"\n\n👀 Preview ready: {pv.get('url') or pv.get('prUrl')}\nThe live site is unchanged."
                    api.fixcard_save(cid, {**card, "state": "done"})
                    api.fixcard_save(ncid, {**card, "kind": "preview", "state": "open", "sha": pv["sha"], "text": base, "at": time.time()})
                    _run(bot.edit_message_text(chat_id=int(card["chat"]), message_id=int(card["msg"]), text=base[:4000],
                                               reply_markup=_kb([[("Go live", f"ss:gl:{ncid}"), ("Not now", f"ss:nn:{ncid}")]]),
                                               disable_web_page_preview=True))
                    return
                text, markup = card["text"] + f"\n\n⚠ The preview is not ready to go live. {res}".rstrip(), None
            elif mode == "live" and st["status"] == "done" and api.fixcard_live(card["project"], card["sha"]):
                text, markup = (card["text"] + f"\n\n✅ Live on {_host(card.get('liveUrl'))}. {res}".rstrip()
                                + "\nTo undo: Site Studio → this site → Roll back live."), None
            else:
                text, markup = card["text"] + f"\n\n⚠ Not published: {res or st['status']}", None
            api.fixcard_save(cid, {**card, "state": "done"})
            _run(bot.edit_message_text(chat_id=int(card["chat"]), message_id=int(card["msg"]), text=text[:4000],
                                       reply_markup=markup, disable_web_page_preview=True))
        except Exception:  # noqa: BLE001
            log.warning("site-studio fix card: could not report the outcome", exc_info=True)
    threading.Thread(target=run, name=f"site-studio-fixcard-{cid}", daemon=True).start()


# ---- Google review replies and offer posts (plan phase 3) -------------------------------------------------
# A second sender, so a slow Google read or a Claude draft never holds up a fix card. Every minute it asks the
# backend whether a sweep is due (at most every 6 hours, 08:00 to 20:00); a sweep returns new reviews with a
# drafted reply, reminders, reviews answered elsewhere, and live specials with a drafted Google offer post.
_GPOLL_S = 60
_GFIRST_S = 120
_GVERBS = {"review": ("rp", "re", "rs"), "post": ("gp", "ge", "gs"), "blog": ("bl", "bv", "be", "bs"), "social": ("sa", "se", "sw", "sx", "ta", "sn")}
_GBUSY = ("open", "editing")


def _stars(n: int) -> str:
    n = max(0, min(5, int(n or 0)))
    return "★" * n + "☆" * (5 - n) if n else "(no star rating)"


_SLABEL = {"tip": "Tip", "showcase": "Showcase", "interactive": "Question for followers", "offer": "Offer or seasonal", "proof": "Customer review", "trend": "Trend"}


def _social_text(card: dict) -> str:
    api = _api()
    try:
        x = api.social_get(card["project"], card["month"], card["post"])
    except Exception:  # noqa: BLE001
        return f"Social post for {card.get('name')} (no longer in Studio)."
    pic = (f"Photo: {x['photo'].rsplit('/', 1)[-1]}" if x.get("photo") else f"Branded picture: “{x.get('headline')}”" if x.get("image") else "No picture")
    if card["month"] == "trend":
        head = f"🔥 Trend post for {card['name']} (on “{x.get('trend')}”). It expires 48 hours after it was drafted."
    else:
        when = time.strftime("%a %b %d", time.strptime(x["date"], "%Y-%m-%d")).replace(" 0", " ")
        head = f"🗓 {card['name']} · {when} at {x.get('time')} · {_SLABEL.get(x.get('type'), x.get('type'))}"
    plat = card.get("platforms") or ""
    return "\n".join([head, "", x["text"], "", f"🖼 {pic}" + (f" · Posts to: {plat}" if plat else "")])


def _gtext(card: dict) -> str:
    if card["kind"] == "social":
        return _social_text(card)
    if card["kind"] == "review":
        lines = [f"⭐ Google review for {card['name']}", f"{_stars(card.get('stars'))} from {card['who']}"
                 + (f" ({str(card.get('date'))[:10]})" if card.get("date") else ""), "",
                 f"“{card['review']}”" if card.get("review") else "(stars only, no words)", "", "Draft reply:", card["draft"]]
        if card.get("low"):
            lines += ["", "⚠ Low rating: read the draft carefully before posting."]
        return "\n".join(lines)
    if card["kind"] == "blog":
        d = card["draft"]
        body = d["body"] if len(d["body"]) <= 2600 else d["body"][:2600].rsplit(" ", 1)[0] + " …(continues)"
        lines = [f"📝 Blog post draft for {card['name']}: “{d['title']}”", d["description"], "", body]
        if d.get("flags"):
            lines += ["", "⚠ Check these claims before publishing: " + ", ".join(d["flags"])]
        lines += ["", f"Publish live adds it to {_host(card.get('liveUrl'))}/blog dated today: a private preview, GitHub's checks, then live."]
        return "\n".join(lines)
    s = card.get("special") or {}
    return "\n".join([f"📣 New special on {card['name']}: draft Google post", "", card["draft"], "",
                      f"It shows on the Google profile until {s.get('ends')}, then Google removes it."
                      + (f"\nLink: {card['url']}" if card.get("url") else "")])


def _gkb(card: dict, cid: str):
    if card["kind"] == "social":
        first = ("Post now", f"ss:ta:{cid}") if card["month"] == "trend" else ("Approve", f"ss:sa:{cid}")
        return _kb([[first, ("Edit", f"ss:se:{cid}")], [("Swap", f"ss:sw:{cid}"), ("Skip", f"ss:sx:{cid}")]])
    if card["kind"] == "review":
        return _kb([[("Post reply", f"ss:rp:{cid}"), ("Edit", f"ss:re:{cid}")], [("Skip", f"ss:rs:{cid}")]])
    if card["kind"] == "blog":
        return _kb([[("Publish live", f"ss:bl:{cid}"), ("Preview first", f"ss:bv:{cid}")], [("Edit", f"ss:be:{cid}"), ("Skip", f"ss:bs:{cid}")]])
    return _kb([[("Post to Google", f"ss:gp:{cid}"), ("Edit", f"ss:ge:{cid}")], [("Skip", f"ss:gs:{cid}")]])


_EDIT_HINT = ("\n\n✏️ Reply to this message with the wording you want, or with a change such as “shorter” or "
              "“mention the free estimate”. The buttons still work meanwhile.")


def _gwatch() -> None:
    time.sleep(_GFIRST_S)
    while True:
        try:
            _gtick()
        except Exception:  # noqa: BLE001
            log.warning("site-studio google cards: round failed", exc_info=True)
        time.sleep(_GPOLL_S)


def _gtick() -> None:
    api, bot = _api(), _state.get("bot")
    if api is None or bot is None or _state.get("loop") is None or not hasattr(api, "gtg_sweep"):
        return
    chat = api.fixcard_chat()
    if not chat:
        return
    if api.gtg_sweep_due():
        for a in api.gtg_scoped(api.gtg_sweep):
            try:
                _gsend(api, bot, chat, a)
            except Exception:  # noqa: BLE001  (one failed card does not stop the rest; it is sent again next sweep)
                log.warning("site-studio google card: send failed (%s)", a.get("kind"), exc_info=True)
    if hasattr(api, "report_due"):
        for pid in api.report_due():
            _greport(api, bot, chat, pid)
    if hasattr(api, "blog_due"):
        for pid in api.blog_due():
            _gblog(api, bot, chat, pid)
    if hasattr(api, "social_sites"):
        _gsocial(api, bot, chat)


def _platforms(api, pid: str) -> str:
    st = api._social_read(api._project(pid))["settings"]
    return ", ".join(n for n, on in (("Facebook", st.get("facebook")), ("Instagram", st.get("instagram")), ("Google", st.get("google"))) if on)


def _gsocial(api, bot, chat: str) -> None:
    """Social posting (plan phase 6): draft months and trends, send their cards, post approved ones on time."""
    for pid in api.social_draft_due():
        try:
            posts = api.social_draft_month(pid)
            st = api._social_read(api._project(pid))["settings"]
            days = ", ".join(api._SOCIAL_DAYS[d] for d in st.get("days") or [])
            name = api._project(pid).get("name") or pid
            month = api._social_next_month(time.time())
            _run(bot.send_message(chat_id=int(chat), text=f"📅 {api._month_name(month)} posts for {name}: {len(posts)} posts on {days} at {st.get('time')}, "
                                                          f"to {_platforms(api, pid)}. Approve each card below; only approved posts go out."))
        except Exception:  # noqa: BLE001  (tried again 6 hours later)
            log.warning("site-studio social drafts failed: project=%s", pid, exc_info=True)
    try:
        if api.social_trends_due():
            api.social_trends()
    except Exception:  # noqa: BLE001
        log.warning("site-studio trend lane failed", exc_info=True)
    for pid in api.social_sites():
        for month, post in api.social_unsent(pid):
            try:
                _gsocial_card(api, bot, chat, pid, month, post)
            except Exception:  # noqa: BLE001
                log.warning("site-studio social card failed: project=%s", pid, exc_info=True)
                break
    for x in api.social_trends_expired():
        card = api.fixcard_get(x["card"]) if x.get("card") else None
        if card:
            api.fixcard_save(x["card"], {**card, "state": "done"})
            _run(bot.edit_message_text(chat_id=int(card["chat"]), message_id=int(card["msg"]), text=(_gtext(card) + "\n\n⌛ Dropped: 48 hours passed. A late trend post does more harm than none.")[:4000]))
    for r in api.social_reminder_due():
        _run(bot.send_message(chat_id=int(chat), text=f"Reminder: {r['waiting']} of {r['name']}'s {api._month_name(r['month'])} posts still need Approve or Skip. "
                                                      "Posts without Approve never go out."))
    for due in api.gtg_scoped(api.social_due):
        card = api.fixcard_get(due["card"]) if due.get("card") else None
        if due["late"]:
            api.social_update(due["project"], due["month"], due["id"], state="missed")
            if card:
                _run(bot.edit_message_text(chat_id=int(card["chat"]), message_id=int(card["msg"]), text=(_gtext(card) + "\n\n⏰ Missed its time (this PC was off). Post it now, or skip it.")[:4000],
                                           reply_markup=_kb([[("Post now", f"ss:sn:{due['card']}"), ("Skip", f"ss:sx:{due['card']}")]])))
            continue
        _gsocial_post(api, bot, due["project"], due["month"], due["id"], due.get("card"))


def _gsocial_card(api, bot, chat: str, pid: str, month: str, post: dict) -> None:
    cid = secrets.token_hex(4)
    card = {"kind": "social", "state": "open", "project": pid, "month": month, "post": post["id"], "name": api._project(pid).get("name") or pid,
            "platforms": _platforms(api, pid), "chat": str(chat), "at": time.time()}
    if post.get("image"):
        with open(post["image"], "rb") as fh:
            _run(bot.send_photo(chat_id=int(chat), photo=fh.read()), timeout=60)
    msg = _run(bot.send_message(chat_id=int(chat), text=_gtext(card)[:4000], reply_markup=_gkb(card, cid), disable_web_page_preview=True))
    card["msg"] = msg.message_id
    api.fixcard_save(cid, card)
    api.social_update(pid, month, post["id"], card=cid)


def _gsocial_result(res: dict) -> str:
    names = {"facebook": "Facebook", "instagram": "Instagram", "google": "Google"}
    ok = [f"{names[k]} {v.get('url') or ''}".strip() for k, v in res["results"].items() if v.get("id")]
    bad = [f"{names[k]}: {v.get('error')}" for k, v in res["results"].items() if v.get("error") and not v.get("id")]
    head = "✅ Posted" if res["state"] == "posted" else "⚠ Posted in part" if res["state"] == "partial" else "⚠ Not posted"
    return head + (": " + " · ".join(ok) if ok else "") + ("\n" + "\n".join(bad) if bad else "")


def _gsocial_post(api, bot, pid: str, month: str, post_id: str, cid: str | None) -> None:
    try:
        res = api.gtg_scoped(api.social_publish, pid, month, post_id)
        text = _gsocial_result(res)
    except Exception as e:  # noqa: BLE001
        text = f"⚠ Not posted: {getattr(e, 'detail', None) or e}"
        log.warning("site-studio social post failed: project=%s", pid, exc_info=True)
    card = api.fixcard_get(cid) if cid else None
    if card:
        api.fixcard_save(cid, {**card, "state": "done"})
        _run(bot.edit_message_text(chat_id=int(card["chat"]), message_id=int(card["msg"]), text=(_gtext(card) + "\n\n" + text)[:4000], disable_web_page_preview=True))


def _gblog(api, bot, chat: str, pid: str) -> None:
    """This month's seasonal blog post (plan phase 5), drafted by Claude, as a card to publish, edit or skip."""
    month = time.strftime("%Y-%m")
    try:
        d = api.blog_draft(pid)
        cid = secrets.token_hex(4)
        card = {"kind": "blog", "state": "open", "project": pid, "name": d["name"], "liveUrl": d.get("liveUrl"), "month": month,
                "draft": {k: d[k] for k in ("slug", "title", "description", "body", "flags")}, "chat": str(chat), "at": time.time()}
        msg = _run(bot.send_message(chat_id=int(chat), text=_gtext(card)[:4000], reply_markup=_gkb(card, cid), disable_web_page_preview=True))
        card["msg"] = msg.message_id
        api.fixcard_save(cid, card)
        api.blog_mark(pid, month, d["slug"])
        log.info("site-studio blog card sent: project=%s", pid)
    except Exception:  # noqa: BLE001  (tried again 6 hours later)
        api.blog_mark(pid, month, None)
        log.warning("site-studio blog draft failed: project=%s", pid, exc_info=True)


def _greport(api, bot, chat: str, pid: str) -> None:
    """Last month's client report (plan phase 4): written by Claude from Studio's numbers, sent to the owner to read."""
    month = api._report_last_month(time.time())
    try:
        rep = api.gtg_scoped(api.report_draft, pid, month)
        head = f"📊 Monthly report for {rep['name']}: {rep['monthName']} (a draft for you to read)"
        tail = "Sending it to the client is up to you: Studio → Visitors → Monthly report has a Copy button."
        body = rep["text"]
        parts = [head + "\n\n" + body + "\n\n" + tail] if len(head) + len(body) + len(tail) < 3900 else \
            [head] + [body[i:i + 3900] for i in range(0, len(body), 3900)] + [tail]
        for part in parts:
            _run(bot.send_message(chat_id=int(chat), text=part, disable_web_page_preview=True))
        api.report_mark(pid, month, True)
        log.info("site-studio monthly report sent: project=%s month=%s", pid, month)
    except Exception:  # noqa: BLE001  (tried again 6 hours later)
        api.report_mark(pid, month, False)
        log.warning("site-studio monthly report failed: project=%s", pid, exc_info=True)


def _gsend(api, bot, chat: str, a: dict) -> None:
    kind = a["kind"]
    if kind in ("review", "post"):
        cid = secrets.token_hex(4)
        card = {"kind": kind, "state": "open", "project": a["project"], "name": a["name"], "draft": a["draft"],
                "chat": str(chat), "at": time.time()}
        if kind == "review":
            card.update(rid=a["rid"], who=a["who"], stars=a["stars"], review=a["review"], date=a.get("at"), low=a.get("low"))
        else:
            card.update(key=a["key"], special=a["special"], url=a.get("url") or "")
        msg = _run(bot.send_message(chat_id=int(chat), text=_gtext(card)[:4000], reply_markup=_gkb(card, cid),
                                    disable_web_page_preview=True))
        card["msg"] = msg.message_id
        api.fixcard_save(cid, card)
        api.gtg_mark(kind, a["project"], a["rid"] if kind == "review" else a["key"], cid)
        log.info("site-studio google card sent: kind=%s project=%s", kind, a["project"])
    elif kind == "remind":
        card = api.fixcard_get(a["card"])
        if card:
            _run(bot.send_message(chat_id=int(chat), reply_to_message_id=int(card["msg"]),
                                  text=f"Reminder: {a['who']}'s review of {a['name']} still has no reply. "
                                       "The buttons on the card above post it, change it or skip it."))
        api.gtg_reminded(a["project"], a["rid"])
    elif kind == "answered":
        card = api.fixcard_get(a["card"])
        if card and card.get("state") in _GBUSY:
            api.fixcard_save(a["card"], {**card, "state": "done"})
            _run(bot.edit_message_text(chat_id=int(card["chat"]), message_id=int(card["msg"]),
                                       text=(_gtext(card) + "\n\n✅ This review has a reply now (from Google or Studio).")[:4000],
                                       disable_web_page_preview=True))
    elif kind == "error":
        _run(bot.send_message(chat_id=int(chat), text=f"⚠ Site Studio could not read the Google reviews for {a['name']}: {a['text']}"))


async def _gpress(api, q, bot, loop, cid: str, card: dict, verb: str) -> None:
    if card["kind"] == "social" and verb != "se":
        await _spress(api, q, bot, loop, cid, card, verb)
        return
    if verb in ("re", "ge", "be", "se"):
        if not _claim(api, cid, card, "editing", ready=("open",)):
            await _answer(q, "Already handled." if card.get("state") not in _GBUSY else "Reply to the card with your change.")
            return
        await _answer(q, "Reply to the card with your change.")
        await _edit(bot, card, _gtext(card) + _EDIT_HINT, _gkb(card, cid))
        return
    if not _claim(api, cid, card, "busy", ready=_GBUSY):
        await _answer(q, "Already handled.")
        return
    if verb == "rs":
        api.fixcard_save(cid, {**card, "state": "done"})
        await _answer(q, "Skipped.")
        await _edit(bot, card, _gtext(card) + "\n\n⏭ Skipped. The review stays without a reply; Studio → Business Profile can still answer it.")
        return
    if verb == "bs":
        api.fixcard_save(cid, {**card, "state": "done"})
        await _answer(q, "Skipped.")
        await _edit(bot, card, _gtext(card) + "\n\n⏭ Skipped: nothing was added to the site.")
        return
    if verb in ("bl", "bv"):
        mode = "live" if verb == "bl" else "preview"
        await _answer(q, "Publishing…" if mode == "live" else "Building a preview…")
        try:
            jid, sha = await loop.run_in_executor(None, api.blog_publish, card["project"], card["draft"], mode)
        except Exception as e:  # noqa: BLE001
            final = getattr(e, "status_code", 0) in (400, 404, 409)
            api.fixcard_save(cid, {**card, "state": "done" if final else "open"})
            await _edit(bot, card, _gtext(card) + f"\n\n⚠ Not published: {getattr(e, 'detail', None) or type(e).__name__}", None if final else _gkb(card, cid))
            return
        card = {**card, "sha": sha, "text": _gtext(card)}
        api.fixcard_save(cid, {**card, "state": "busy"})
        await _edit(bot, card, card["text"] + ("\n\n⏳ Publishing live: preview, GitHub's checks, then live. Takes a few minutes."
                                               if mode == "live" else "\n\n⏳ Building a private preview. Takes a few minutes."))
        _follow(api, cid, card, jid, mode)
        return
    if verb == "gs":
        await loop.run_in_executor(None, api.gtg_skip_post, card["project"], card["key"])
        api.fixcard_save(cid, {**card, "state": "done"})
        await _answer(q, "Skipped.")
        await _edit(bot, card, _gtext(card) + "\n\n⏭ Skipped: not posted to Google.")
        return
    await _answer(q, "Posting to Google…")
    await _edit(bot, card, _gtext(card) + "\n\n⏳ Posting to Google…")
    try:
        if verb == "rp":
            await loop.run_in_executor(None, api.gtg_scoped, api.gtg_reply, card["project"], card["rid"], card["draft"])
            done = "✅ Reply posted on Google."
        else:
            res = await loop.run_in_executor(None, api.gtg_scoped, api.gtg_post_offer, card["project"], card["key"],
                                             card["draft"], card.get("special") or {}, card.get("url") or "")
            done = ("✅ Posted on Google." + (" Google is checking it before it shows." if res.get("state") == "PROCESSING" else "")
                    + (f"\n{res['url']}" if res.get("url") else ""))
    except Exception as e:  # noqa: BLE001  (an HTTPException's detail is written for the owner)
        detail = getattr(e, "detail", None) or f"{type(e).__name__}"
        final = getattr(e, "status_code", 0) in (400, 404, 409)
        api.fixcard_save(cid, {**card, "state": "done" if final else "open"})
        await _edit(bot, card, _gtext(card) + f"\n\n⚠ Not posted: {detail}", None if final else _gkb(card, cid))
        return
    api.fixcard_save(cid, {**card, "state": "done"})
    await _edit(bot, card, _gtext(card) + "\n\n" + done)


async def _spress(api, q, bot, loop, cid: str, card: dict, verb: str) -> None:
    if not _claim(api, cid, card, "busy", ready=_GBUSY):
        await _answer(q, "Already handled.")
        return
    pid, month, post = card["project"], card["month"], card["post"]
    try:
        if verb == "sx":
            await loop.run_in_executor(None, lambda: api.social_update(pid, month, post, state="skipped"))
            api.fixcard_save(cid, {**card, "state": "done"})
            await _answer(q, "Skipped.")
            await _edit(bot, card, _gtext(card) + "\n\n⏭ Skipped: it will not be posted.")
        elif verb == "sa":
            x = await loop.run_in_executor(None, api.social_approve, pid, month, post)
            api.fixcard_save(cid, {**card, "state": "open"})
            await _answer(q, "Approved.")
            await _edit(bot, card, _gtext(card) + f"\n\n✅ Approved: it posts on {x['date']} at {x.get('time')}. Skip still stops it.",
                        _kb([[("Skip", f"ss:sx:{cid}")]]))
        elif verb in ("ta", "sn"):
            if verb == "ta":
                await loop.run_in_executor(None, api.social_approve, pid, month, post)
            await _answer(q, "Posting…")
            await _edit(bot, card, _gtext(card) + "\n\n⏳ Posting…")
            await loop.run_in_executor(None, _gsocial_post, api, bot, pid, month, post, cid)
        elif verb == "sw":
            await _answer(q, "Writing a different post…")
            await _edit(bot, card, _gtext(card) + "\n\n⏳ Writing a different post…")
            x = await loop.run_in_executor(None, api.social_swap, pid, month, post)
            if x.get("image"):
                with open(x["image"], "rb") as fh:
                    await bot.send_photo(chat_id=int(card["chat"]), photo=fh.read(), reply_to_message_id=int(card["msg"]))
            api.fixcard_save(cid, {**card, "state": "open"})
            await _edit(bot, card, _gtext(card) + "\n\n🔄 Swapped for a different post" + (" (its new picture is just below)." if x.get("image") else "."), _gkb(card, cid))
        else:
            api.fixcard_save(cid, {**card, "state": "open"})
            await _answer(q, "This button has expired.")
    except Exception as e:  # noqa: BLE001
        api.fixcard_save(cid, {**card, "state": "open"})
        await _edit(bot, card, _gtext(card) + f"\n\n⚠ {getattr(e, 'detail', None) or type(e).__name__}", _gkb(card, cid))


async def _on_reply(update, context) -> None:
    """A reply to a card waiting for an Edit becomes its new draft (Claude applies the change). Any other message
    goes on to Hermes as usual."""
    from telegram.ext import ApplicationHandlerStop
    msg = getattr(update, "message", None)
    api = _api()
    rt = getattr(msg, "reply_to_message", None) if msg else None
    if api is None or rt is None or not getattr(msg, "text", None) or not hasattr(api, "fixcard_find"):
        return
    cid, card = api.fixcard_find(str(msg.chat_id), rt.message_id)
    if not card or str(getattr(msg.from_user, "id", "")) != card["chat"]:
        return
    _state["loop"] = loop = asyncio.get_running_loop()
    bot = context.bot if getattr(context, "bot", None) is not None else _state["bot"]
    try:
        if _claim(api, cid, card, "busy", ready=("editing",)):
            await _edit(bot, card, _gtext(card) + "\n\n⏳ Rewriting the draft…")
            try:
                if card["kind"] == "social":
                    x = await loop.run_in_executor(None, api.social_redraft, card["project"], card["month"], card["post"], msg.text)
                    if x.get("image"):
                        with open(x["image"], "rb") as fh:
                            await bot.send_photo(chat_id=int(card["chat"]), photo=fh.read(), reply_to_message_id=int(card["msg"]))
                    new = card.get("draft")
                elif card["kind"] == "blog":
                    new = await loop.run_in_executor(None, api.blog_redraft, card["project"], card["draft"], msg.text)
                else:
                    new = await loop.run_in_executor(None, api.gtg_redraft, card["kind"], card["project"],
                                                     card.get("rid") or card.get("key"), card["draft"], msg.text, card.get("special"))
            except Exception as e:  # noqa: BLE001
                api.fixcard_save(cid, {**card, "state": "editing"})
                await _edit(bot, card, _gtext(card) + f"\n\n⚠ {getattr(e, 'detail', None) or type(e).__name__}. Reply again, or use the buttons."
                            + _EDIT_HINT, _gkb(card, cid))
            else:
                card = {**card, "draft": new, "state": "open"}
                api.fixcard_save(cid, card)
                await _edit(bot, card, _gtext(card) + "\n\n✏️ Rewritten from your message. Edit again if needed.", _gkb(card, cid))
    except Exception:  # noqa: BLE001
        log.warning("site-studio card edit failed", exc_info=True)
    raise ApplicationHandlerStop  # the reply was about the card, not a message for Hermes
