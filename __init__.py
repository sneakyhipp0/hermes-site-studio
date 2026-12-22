"""Site Studio: backend routes + Desktop page, plus the site doctor's fix cards on Telegram.
No model-visible tools or hooks."""


def register(ctx):
    """The Desktop page and the dashboard API are loaded by Hermes from desktop/ and dashboard/. Here: the
    Telegram buttons that publish a fix the site doctor prepared (telegram_fixes.py, gateway only)."""
    try:
        from . import telegram_fixes
    except ImportError:  # loaded as a plain module (no package): load the file beside this one
        import importlib.util
        import pathlib
        import sys
        path = pathlib.Path(__file__).with_name("telegram_fixes.py")
        spec = importlib.util.spec_from_file_location("site_studio_telegram_fixes", path)
        telegram_fixes = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = telegram_fixes
        spec.loader.exec_module(telegram_fixes)
    register_tg = getattr(ctx, "register_telegram_handler", None)
    if callable(register_tg):
        register_tg(telegram_fixes.factory)
    return None
