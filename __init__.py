"""Site Studio: backend routes + Desktop page only; no model-visible tools or hooks."""


def register(ctx):
    """The Desktop page and the dashboard API are the only plugin surfaces."""
    return None
