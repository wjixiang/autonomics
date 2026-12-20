import csv


def estimate(rows):
    times = sorted({int(r["time"]) for r in rows})
    prob, median = 1.0, None
    for t in times:
        risk = sum(int(r["time"]) >= t for r in rows)
        week = [r for r in rows if int(r["time"]) == t]
        events = sum(r["cens"] == "1" for r in week)
        if risk:
            prob *= 1 - events / risk
        if median is None and prob <= 0.5:
            median = t
    return median


with open("gehan.csv") as f:
    study = list(csv.DictReader(f))

for arm in ["6-MP", "control"]:
    rows = [r for r in study if r["treat"] == arm]
    print(arm, estimate(rows))
