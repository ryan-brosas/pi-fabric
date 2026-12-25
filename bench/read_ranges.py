"""Requested 1-based line intervals, not bytes returned after host truncation."""


class ReadRanges:
    def __init__(self):
        self.seen = {}
        self.repeated = 0
        self.overlapping = 0

    def observe(self, name, args):
        path = args.get("path") if isinstance(args, dict) else None
        if not isinstance(path, str) or not path:
            return
        if name in ("edit", "write", "pi.edit", "pi.write"):
            self.seen.pop(path, None)
            return
        if name not in ("read", "pi.read"):
            return
        start, count = args.get("offset", 1), args.get("limit")
        if type(start) is not int or start < 1:
            return
        if count is not None and (type(count) is not int or count < 1):
            return
        end = start + count if count is not None else float("inf")
        prior = self.seen.setdefault(path, set())
        if (start, end) in prior:
            self.repeated += 1
        elif any(start < b and a < end for a, b in prior):
            self.overlapping += 1
        prior.add((start, end))
