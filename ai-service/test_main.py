from fastapi.testclient import TestClient
from main import app

c = TestClient(app)

def test_forecast_weights():
    r = c.post("/forecast", json={"opportunities": [
        {"stage": "proposal", "amount_cents": 100000}, {"stage": "won", "amount_cents": 50000}, {"stage": "lost", "amount_cents": 1}]}).json()
    assert r["weighted_forecast_cents"] == 50000 and r["won_cents"] == 50000 and r["win_rate_pct"] == 50

def test_forecast_rejects_bad_stage():
    assert c.post("/forecast", json={"opportunities": [{"stage": "x", "amount_cents": 1}]}).status_code == 422

def test_score_explains():
    r = c.post("/score", json={"has_phone": True, "company_count": 3, "business_email": True, "open_opps": 0, "activities": 0}).json()
    assert r["score"] == 60 and len(r["factors"]) == 3

def test_empty_forecast():
    assert c.post("/forecast", json={"opportunities": []}).json()["win_rate_pct"] is None

def test_analytics():
    r=c.post('/analytics',json={'opportunities':[{'stage':'won','amount_cents':100,'age_days':2},{'stage':'lost','amount_cents':100,'age_days':3},{'stage':'lead','amount_cents':100,'age_days':4}]})
    assert r.json()=={'conversion_pct':50.0,'average_open_age_days':4.0}

def test_analytics_invalid_age():
    assert c.post('/analytics',json={'opportunities':[{'stage':'lead','amount_cents':1,'age_days':-1}]}).status_code==422
