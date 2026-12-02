# Physics-Informed Ground-Truth & ML Performance Estimation Pipeline

This document outlines a practical pipeline for building a ground-truth dataset and training a physics-informed machine learning model to estimate climbing performances—and their uncertainty—more accurately than pure parameter-assumed physics, while projecting results onto a standardised **60 kg reference rider**.

---

## 1. Design Philosophy: Physics-Informed Residual Modeling

Rather than training an end-to-end black-box neural network to predict power or W/kg directly from GPX coordinates, the pipeline keeps the core Newtonian cycling power equation fixed and trains the ML model to predict **unobserved physical nuisance parameters** and **uncertainty**:

- **Fixed physics backbone:** Gravity ($P_{\text{grav}}$), rolling resistance ($P_{\text{roll}}$), aerodynamic drag ($P_{\text{aero}}$), and air density ($\rho$).
- **Learned residual / latent targets:**
  - Effective aerodynamic multiplier $k_{\text{draft}} = C_dA_{\text{eff}} / C_dA_0$ (capturing drafting, peloton shelter, and climbing posture).
  - Effective rolling resistance $C_{rr,\text{eff}}$ (capturing tarmac quality, wet/dry state, cobbles/gravel).
  - Residual wind/environment bias and **heteroscedastic uncertainty** $\hat{\sigma}_{\text{model}}(x)$.

This drastically reduces the number of labeled climbs required, prevents physically impossible extrapolations (e.g., negative drag or violated mass scaling), and lets the model focus its capacity on the variables that are genuinely hard to observe from a GPX file alone.

---

## 2. Pipeline Architecture

```mermaid
flowchart TD
    A["Public Power GPX / FIT Files\n(Strava, Intervals.icu, Race Telemetry)"] --> B["Ingestion & Synchronization\n(DEM Elevation, ERA5/Open-Meteo Weather,\nOSM Road Surface, Rider & Meter Metadata)"]
    B --> C["Automated QC & Physical Filtering\n(GPS/Ele Glitch Filter, Implied CdA Bounds,\nDrivetrain Location Standardization)"]
    C --> D["Physics-Informed Residual Training\n(Heteroscedastic NLL Loss + Device Priors\n+ Per-Ride Nuisance Bias b_r)"]
    D --> E["Trained Model\nPredicts (k_draft, Crr_eff, sigma_model)"]
    E --> F["Inference on Unlabeled GPX\nInfer Climb Environment & Drafting State"]
    F --> G["Forward Physics Simulation\nStandardised 60 kg Reference Rider\n(Fixed m_bike, Canonical CdA_60)"]
    G --> H["Descriptive Output\n60 kg W/kg, P_60, Calibrated Uncertainty Band"]
```

---

## 3. Building the Ground-Truth Dataset

### 3.1 Data Sources
1. **Public rider power files:** Pro and elite amateur riders who publicly share power data (e.g., via Strava or Intervals.icu), plus official race telemetry where available.
2. **Rider & equipment metadata:** Listed race weight ($m_i$), height ($h_i$), bike mass estimate ($m_{\text{bike}}$), and power meter model/type (dual-sided spider/pedal, single-sided crank, hub, or unknown).
3. **Environmental & route enrichment:**
   - DEM-corrected elevation and smoothed gradient profile.
   - Historical weather matched by climb location and UTC timestamp (temperature, pressure, humidity, wind speed/direction).
   - Road surface and smoothness tags (e.g., OpenStreetMap `surface` / `smoothness` plus precipitation history for wet/dry state).

### 3.2 Supervision Without Ground-Truth $C_dA$ Labels
Wind-tunnel $C_dA$ measurements are rarely available for real race climbs, but they are not required to supervise the model:

- **Measured power ($P_{\text{meas}}$) as the direct target:** Forward-pass the predicted $(k_{\text{draft}}, C_{rr,\text{eff}})$ through the physics equation using the rider's actual $(m_i, m_{\text{bike}}, C_dA_{0,i})$ to compute $\hat{P}$, and compute the loss directly against $P_{\text{meas}}$.
- **Baseline solo $C_dA_{0,i}$ estimation:** For riders with multiple public rides, estimate a per-rider solo climbing baseline $C_dA_{0,i}$ from steep/calm solo segments (Virtual Elevation / nonlinear least squares) or an anthropometric prior (e.g., body surface area scaling with $h_i^{0.725} m_i^{0.425}$).
- **Paired-rider differential labels (high-value subset):** Whenever two or more riders with power meters ride the same climb in the same race, their **power difference** cancels out shared wind, air density, road surface, and DEM errors—isolating drafting shelter and mass scaling far more cleanly than single-rider climbs.

### 3.3 Automated Quality-Control Gates
Before a climb enters the training set, apply automated physical sanity checks:
- **Implied $C_dA_{\text{eff}}$ bounds:** Reject segments where inverting the physics equation under reported weather yields physically impossible drag (e.g., $< 0.08\text{ m}^2$ or $> 0.55\text{ m}^2$ in calm air).
- **Sensor dropouts & spikes:** Reject files with flatlined power, unrealistic cadence/power spikes, or large zero-offset step changes.
- **Elevation/GPS consistency:** Reject climbs where GPS distance vs. map-matched distance or barometric vs. DEM ascent diverges beyond a set threshold.

---

## 4. Handling Power Meter Uncertainty & Bias

Power meters introduce both **random measurement noise** (~1–2% CV) and **systematic bias** (single-sided L/R imbalance of ±2–4%, thermal zero-offset drift, and drivetrain location differences of ~2–3% between hub and crank/pedal meters).

### 4.1 Drivetrain Standardization
Normalize all measured power to a single reference point (e.g., crank/pedal power) before training by applying a fixed drivetrain efficiency correction ($\eta_{\text{drive}} \approx 0.975\text{–}0.98$) to rear-hub measurements.

### 4.2 Heteroscedastic Loss with Device Priors
Train the model to output both a mean prediction $\hat{\mu}(x)$ and an aleatoric variance $\hat{\sigma}_{\text{model}}^2(x)$ under a **Gaussian Negative Log-Likelihood (NLL)** loss, adding a fixed device-dependent measurement variance $\sigma_{\text{pm}}^2$:

$$\mathcal{L} = \frac{1}{2}\log\big(\hat{\sigma}_{\text{model}}^2(x) + \sigma_{\text{pm}}^2\big) + \frac{\big(P_{\text{meas}} - \hat{\mu}(x)\big)^2}{2\big(\hat{\sigma}_{\text{model}}^2(x) + \sigma_{\text{pm}}^2\big)}$$

Suggested prior $\sigma_{\text{pm}}$ tiers (as a fraction of power):

| Meter Category | Typical $\sigma_{\text{pm}}$ Prior | Notes |
| --- | --- | --- |
| Dual-sided spider / pedal (calibrated) | 1.5% | Highest weight in loss |
| Single-sided crank / pedal | 3.5% | Accounts for L/R imbalance |
| Unknown / unverified source | 4.0% | Down-weighted automatically |

This allows noisy or single-sided files to contribute signal without distorting the learned physics parameters.

### 4.3 Per-Ride / Per-Rider Nuisance Bias Terms
During training, include a small regularized multiplicative bias parameter $b_r \sim \mathcal{N}(1, 0.02^2)$ per ride (or per rider-season) so that stale listed rider weights or slight meter miscalibrations are absorbed by $b_r$ rather than leaking into weather, gradient, or drafting features. At inference time, set $b_r = 1$.

---

## 5. Transforming to a Standardised 60 kg Reference Rider

### 5.1 Why Linear Scaling Fails
Scaling measured power linearly by $60 / m_{\text{actual}}$ is physically incorrect:
- **Gravity & rolling resistance** scale with total system mass $(m_{\text{rider}} + m_{\text{bike}})$, where $m_{\text{bike}}$ (~7.5–8.0 kg) is nearly constant across riders. Lighter riders carry a higher bike-to-body weight fraction.
- **Aerodynamic drag** scales with $C_dA$ (roughly body surface area $\propto m^{2/3}$), not linearly with mass. Heavier riders have a lower $C_dA / m$ ratio and therefore an advantage on shallower, faster climbs.

### 5.2 Two-Step Physical Projection
To make cross-rider and cross-era comparisons **descriptive rather than exploratory** (independent of any individual rider's unknown race-day weight):

1. **Infer climb environment & drafting state:**
   - For a labeled training ride, infer $(k_{\text{draft}}, C_{rr,\text{eff}})$ using the rider's actual $(m_i, m_{\text{bike}}, C_dA_{0,i})$.
   - For an unlabeled target GPX at inference, predict $(\hat{k}_{\text{draft}}, \hat{C}_{rr,\text{eff}}, \hat{\sigma}_{\text{model}})$ from route, speed, weather, and race-context features.
2. **Forward-simulate the 60 kg reference rider:**
   Fix canonical reference constants—$m_{\text{ref}} = 60.0\text{ kg}$, a fixed $m_{\text{bike}}$ (e.g., $7.5\text{–}8.0\text{ kg}$), and a fixed canonical solo climbing $C_dA_{60}$ (e.g., $0.30\text{–}0.32\text{ m}^2$ on the hoods/tops)—and compute the power required for that reference rider to match the **exact observed speed profile** $v(t)$:

$$P_{60}(t) = \frac{(60 + m_{\text{bike}}) g \sin\theta \, v(t) + \hat{C}_{rr,\text{eff}}(60 + m_{\text{bike}}) g \cos\theta \, v(t) + \frac{1}{2}\rho \, (\hat{k}_{\text{draft}} C_dA_{60}) \, v_{\text{air}}(t)^2 v(t)}{\eta_{\text{drive}}}$$

$$\text{W/kg}_{60} = \frac{\overline{P}_{60}}{60.0}$$

Uncertainty in $(\hat{k}_{\text{draft}}, \hat{C}_{rr,\text{eff}}, \text{wind})$ is propagated (analytically via RSS or via Monte Carlo sampling) directly into a calibrated confidence interval around $\text{W/kg}_{60}$.

---

## 6. Model Selection, Features & Validation

### 6.1 Recommended Model Progression by Dataset Size
- **50–300 climbs:** Bayesian hierarchical regression or Gradient Boosted Trees (LightGBM / CatBoost with NLL/quantile loss) predicting $(k_{\text{draft}}, C_{rr,\text{eff}}, \sigma)$. Easier to regularize and calibrate than a deep NN.
- **300–2,000+ climbs:** Small physics-constrained MLP (2–3 hidden layers with softplus/sigmoid output bounds on $k_{\text{draft}}$ and $C_{rr,\text{eff}}$) trained end-to-end through the differentiable physics layer with heteroscedastic NLL loss.
- **Sequence-level extension (optional):** 1D CNN or lightweight temporal model over resampled 50–100 m climb bins to capture pacing, hairpin accelerations, and mid-climb attacks.

### 6.2 Core Input Features
- **Kinematics:** Mean speed, speed variance, acceleration profile, climb duration, VAM.
- **Terrain & surface:** Mean/max/variance of gradient, elevation (air density), OSM surface/smoothness class, wet/dry indicator.
- **Meteorology:** Headwind component, crosswind magnitude (yaw angle), temperature, air density $\rho$.
- **Race context (when available):** Solo vs. peloton/group indicator, group size, position in stage (accumulated kJ / km).

### 6.3 Leakage-Free Validation Strategy
Never use random k-fold cross-validation—multiple riders from the same race share identical wind/road conditions, and multiple climbs from the same rider share body mass and meter calibration.

Always evaluate with:
1. **Leave-One-Race-Out (LORO) CV:** Tests generalization to unseen weather, climbs, and race dynamics.
2. **Leave-One-Rider-Out (LORO-Rider) CV:** Tests generalization to unseen riders and power meters.
3. **Calibration metrics:** Report both point accuracy (MAE / RMSE in W and W/kg) and uncertainty calibration (Prediction Interval Coverage Probability, e.g., verifying that 90% intervals contain ~90% of held-out measurements).

---

## 7. Next Steps & Open Decisions

- [ ] **Lock canonical 60 kg reference constants:** Decide fixed $m_{\text{bike}}$ (e.g., $7.5$ or $8.0\text{ kg}$), canonical solo climbing $C_dA_{60}$ (e.g., $0.31\text{ m}^2$), and $\eta_{\text{drive}}$ ($0.975$) so all historical and future outputs share one invariant definition.
- [ ] **Assemble a seed dataset (50–100 climbs):** Collect public power files across varied gradients (4%–12%), solo vs. group situations, and multiple races/riders, tagged with meter type and weather.
- [ ] **Benchmark against the current physics baseline:** Evaluate MAE, bias, and interval coverage of the current deterministic physics model on the seed dataset before introducing learned residual corrections.
- [ ] **Prototype residual model:** Train a baseline LightGBM / small physics-constrained MLP with heteroscedastic NLL loss under leave-one-race-out CV and compare against the deterministic baseline.
