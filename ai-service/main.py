from typing import Literal
from fastapi import FastAPI
from pydantic import BaseModel, Field

app = FastAPI(title="ClientSphere Sales Intelligence")

# Documented assumption: stage -> win probability (reproducible, no ML)
PROB = {"lead": 0.10, "qualified": 0.25, "proposal": 0.50, "negotiation": 0.75, "won": 1.0, "lost": 0.0}

class Opp(BaseModel):
    stage: Literal["lead", "qualified", "proposal", "negotiation", "won", "lost"]
    amount_cents: int = Field(ge=0)

class ForecastIn(BaseModel):
    opportunities: list[Opp]

class ScoreIn(BaseModel):
    has_phone: bool
    company_count: int = Field(ge=0)
    business_email: bool
    open_opps: int = Field(ge=0)
    activities: int = Field(ge=0)

@app.get("/health")
def health():
    return {"ok": True}

@app.post("/forecast")
def forecast(p: ForecastIn):
    by, total, weighted, won = {}, 0, 0.0, 0
    for o in p.opportunities:
        d = by.setdefault(o.stage, {"count": 0, "amount_cents": 0})
        d["count"] += 1; d["amount_cents"] += o.amount_cents
        if o.stage not in ("won", "lost"):
            total += o.amount_cents
            weighted += o.amount_cents * PROB[o.stage]
        if o.stage == "won":
            won += o.amount_cents
    closed = by.get("won", {"count": 0})["count"] + by.get("lost", {"count": 0})["count"]
    return {"total_pipeline_cents": total, "weighted_forecast_cents": round(weighted), "won_cents": won,
            "win_rate_pct": round(100 * by.get("won", {"count": 0})["count"] / closed) if closed else None,
            "by_stage": by, "assumptions": PROB}

@app.post("/score")
def score(p: ScoreIn):
    f = []
    if p.business_email: f.append({"factor": "Business email domain", "points": 25})
    if p.has_phone: f.append({"factor": "Phone number on file", "points": 15})
    if p.company_count: f.append({"factor": f"Linked to {p.company_count} company(ies)", "points": min(20, 10 * p.company_count)})
    if p.open_opps: f.append({"factor": "Has open opportunity", "points": 25})
    if p.activities: f.append({"factor": f"{p.activities} logged activities", "points": min(15, 5 * p.activities)})
    return {"score": sum(x["points"] for x in f), "factors": f}

class AgedOpp(Opp):
    age_days: float = Field(ge=0)
class AnalyticsIn(BaseModel):
    opportunities: list[AgedOpp]
@app.post('/analytics')
def analytics(p: AnalyticsIn):
    closed = [o for o in p.opportunities if o.stage in ('won','lost')]
    opened = [o for o in p.opportunities if o.stage not in ('won','lost')]
    return {'conversion_pct': round(100*sum(o.stage=='won' for o in closed)/len(closed),2) if closed else None,
            'average_open_age_days': round(sum(o.age_days for o in opened)/len(opened),2) if opened else None}
