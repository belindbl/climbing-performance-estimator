# Commercial Market Assessment: Personal Power Estimation & B2B Prospects

This document evaluates commercial demand, competitive dynamics, pricing benchmarks, strategic risks, and go-to-market paths for **personal cycling power estimation (B2C)** and **business-to-business (B2B)** offerings built on the `cl-perf` physics, terrain-shelter, and 3D comparison engine.

---

## 1. Executive Summary

The commercial outlook splits sharply between **standalone personal power estimation (B2C)** and **B2B performance intelligence / visualization**:

- **Pure B2C "virtual power meter" is a tough standalone business.** Entry-level physical power meters now cost under \$200, and the cyclists most willing to pay \$100–\$180/year for analytics software almost always already own one. Casual cyclists without power meters show low willingness to pay (\$0–\$30/year).
- **B2C works best as a low-cost niche utility + viral top-of-funnel** anchored around *environmental attribution* ("how much did wind and mountain shelter cost me?") and *pro-comparison storytelling* ("race your GPX side-by-side against Tour de France climbs in 3D on a standardised 60 kg scale").
- **B2B holds significantly stronger commercial pull** precisely where physical power meters *cannot* solve the problem: analyzing **riders who withhold power data** (pro racing media, broadcast storytelling, WorldTour/Devo scouting and rival intelligence), plus **embeddable 3D course/pacing visualization** for race organizers and coaching platforms.

### Opportunity Summary Matrix

| Segment | Customer Type | Core Unmet Need | Typical Willingness to Pay | Sales Friction | Fit with `cl-perf` |
| --- | --- | --- | --- | --- | --- |
| **B2C Virtual Power** | Cyclists without power meters | "What watts did I do on that climb?" | Low (\$0–\$25/yr) | Low (self-serve) | Moderate (commoditized by hardware price drop) |
| **B2C Pro-Compare & Aero/Wind** | Enthusiasts, KOM hunters, race fans | Side-by-side 3D climb replays, wind/shelter breakdown | Low–Mod (\$20–\$45/yr) | Low (self-serve) | Strong (high viral shareability) |
| **B2B Media & Broadcast** | Cycling outlets, creators, TV graphics | Credible W/kg + uncertainty + 3D climb replays when pros hide power | Medium (\$300–\$2,500/mo or per Grand Tour) | Low–Medium | **Very High** (fastest path to revenue) |
| **B2B Pro Teams & Scouting** | WorldTour, ProTeam, Devo squads, agents | Standardised 60 kg benchmarking of rivals & U23/Junior prospects | High (€3k–€15k/team/yr) | High (trust & validation required) | **Very High** (unique pain point) |
| **B2B Coaching / App API** | Training platforms, endurance coaches | Drop-in DEM wind-shelter & virtual power enrichment API | Medium (metered / \$200–\$2k/mo) | Medium | High |
| **B2B Events & Tourism** | Gran Fondos, sportives, cycling tours | Interactive 3D climb recon & target-time pacing tools | Medium (€1k–€5k/event) | Medium | Moderate–High |

---

## 2. B2C Analysis: Commercial Interest in Personal Power Estimation

### 2.1 Market Backdrop
- **Power meter hardware** is a \$420M–\$530M global market growing at ~5.2%–5.6% CAGR (projected toward \$850M–\$1.08B by 2035). Pedal-based meters lead (~48% share) due to multi-bike portability, and hardware prices have compressed sharply—entry-level single-sided crank/pedal meters now start under \$200.
- **Cycling analytics & training software** is larger and faster-growing (\$1.1B–\$1.5B, ~8.7%–13.1% CAGR), driven by structured training, AI pacing, and cloud telemetry sync.

### 2.2 The B2C Virtual Power Paradox
Selling *personal power estimation* directly to consumers runs into a structural squeeze:
1. **High-WTP cyclists already have power meters:** Triathletes, racers, and structured-training enthusiasts paying \$100–\$180/yr for TrainingPeaks, Best Bike Split, or Vekta almost universally ride with hardware power meters. They do not need GPX-estimated power for their own workouts—though they *do* pay for **weather/aero analysis** and **race pacing**.
2. **No-power-meter cyclists have low WTP:** Recreational riders who skip a \$200 power meter rarely pay \$10/month for a software estimate, especially when Strava already displays a rough free estimate.

### 2.3 Real B2C Niches Where Users Actually Pay
Rather than positioning as a generic "power meter replacement," commercial B2C interest concentrates in three adjacent niches:
1. **Environmental & Aero Attribution (myWindsock's wedge):** Riders *with or without* power meters want to know how much headwind, air density, and terrain shelter affected a climb or KOM attempt.
2. **Pro-vs-Amateur 3D Climb Comparison:** Cycling fans riding iconic climbs (Alpe d'Huez, Stelvio, La Redoute, Tourmalet) love comparing their GPX side-by-side against pro ascents—visualized on 3D DEM terrain with wind streamlines and normalised to a standardised 60 kg benchmark.
3. **Travel / Rental / Gravel / Multi-Bike Gaps:** Enthusiasts riding rental bikes on cycling holidays (Mallorca, Alps, Pyrenees) or secondary gravel/commuter bikes without power meters want credible climb power estimates with honest uncertainty ranges rather than Strava's uncalibrated guesses.

### 2.4 B2C Competitive Landscape & Pricing Benchmarks

| Platform | Primary Positioning | Pricing Benchmark | Core Gap Relative to `cl-perf` |
| --- | --- | --- | --- |
| **Strava** | Social hub & segment leaderboards (100M+ users) | Free / ~\$80/yr | Basic estimated power ignores wind, drafting, and terrain shelter; no uncertainty bounds. |
| **myWindsock** | Weather impact (`wImpact`), CdA & segment windsocks | Free / £10–£25/yr (~\$20–\$30/yr) | Strong weather/aero focus, but limited 3D DEM terrain visualization and no multi-rider climb playback or moto/paceline segmentation. |
| **Best Bike Split** | Physics-based TT & triathlon pacing plans | Free / ~\$119/yr (\$19/mo) + coach tiers | Built for forward pacing *with* a power meter; less focused on retrospective multi-rider climb analysis or pro scouting. |
| **Intervals.icu** | Full training load, eFTP, power-duration analytics | Free / \$4/mo voluntary supporter | Relies primarily on measured power files; minimal 3D terrain or drafting-segmented virtual power. |
| **VeloViewer** | Strava data explorer, 3D profiles, Explorer tiles | Free trial / £10–£20/yr (+ WorldTour B2B) | Visualizes routes and profiles brilliantly, but does not run a physics power/drafting/wind-shelter estimation engine. |
| **Vekta** | AI-assisted CP/$W'$ coaching & pro analytics | €19.99/mo or €179.99/yr (free for coaches) | Built around measured power telemetry for athletes/teams, not GPX-only estimation. |

**Pricing takeaway for B2C:** Independent cycling analytics tools with narrow utility cluster at **\$20–\$40/year** (VeloViewer, myWindsock, Intervals.icu). Breaking above \$100/year requires becoming a rider's primary training/pacing hub (Best Bike Split, Vekta).

---

## 3. B2B Prospects (Ranked by Commercial Viability)

In B2B, the inability to measure a rider's power directly is **not** solved by cheap power meters—because teams, media, and fans do not control rival riders' hardware or privacy settings.

### 3.1 Tier 1: Cycling Media, Creators & Broadcast Graphics *(Best Near-Term Wedge)*
- **Target buyers:** Digital cycling media (Escape Collective, Cyclingnews, Velo, Rouleur), data-focused YouTube/podcast creators (Lanterne Rouge, Chris Horner-style tactical breakdowns, regional cycling channels), and TV broadcast graphics partners (TNT/Eurosport, ASO/Flanders Classics production houses, TSPI/NEP).
- **Pain point:** Top GC riders routinely withhold power data from Strava. Media outlets currently rely on raw VAM or manual spreadsheet W/kg guesses that ignore upwind mountain shelter, moto/paceline drafting, and uncertainty ranges—and lack engaging visual assets beyond static 2D elevation profiles.
- **Value proposition:**
  - **One-click 3D climb replays** (1x–16x side-by-side rider comparison on high-res draped satellite/DEM terrain with subtle wind streamlines).
  - **Transparent, defensible methodology:** Standardised 60 kg W/kg + aSLP + explicit uncertainty ranges (RSS tolerances + CFD–WT moto span) + upwind DEM terrain wind cover (`Sx`).
  - **Exportable media assets:** Branded embeddable web widgets, high-res video/GIF clips, and clean segment comparison tables ready within minutes of a stage finish.
- **Monetization:** \$300–\$1,000/month for independent media/creators; \$2,500–\$15,000 per Grand Tour or season license for major broadcasters/graphics partners.

### 3.2 Tier 2: WorldTour, ProTeam & Development Squad Scouting / Rival Intelligence *(Highest ACV)*
- **Target buyers:** 18 Men's WorldTeams, 15 Women's WorldTeams, ~17 ProTeams, ~30+ U23/Junior development squads, national federations, and rider management agencies.
- **Pain point:** Teams already have rich internal tools for their *own* riders' power meters, but scouting **unsigned juniors/U23 riders** and benchmarking **rival GC contenders** requires extracting physiological performance from timing splits, race GPX/telemetry, and public Strava files where power is hidden or meters are uncalibrated.
- **Value proposition:**
  - **Standardised 60 kg performance index** across eras, climbs, and weather conditions—removing unknown rider weight and normalizing for altitude (aSLP), wind, upwind terrain shelter, and drafting/moto context.
  - **Uncertainty-aware scouting triage:** Explicit confidence intervals prevent scouts from over-indexing on a wind-aided or moto-assisted breakout climb.
  - **Precedent:** VeloViewer's *WorldTour Package* (adopted across virtually all WorldTeams and AIOCC race organizers) proves pro teams readily pay for specialized, lightweight third-party spatial/route tools that save sports directors and performance analysts time.
- **Monetization:** €3,000–€15,000/team/year SaaS or enterprise license.
- **Gatekeeper requirement:** Pro teams will demand **empirical validation against real power-meter ground truth** (MAE, bias, and interval coverage across varied climbs, as outlined in [ml-ground-truth-pipeline.md](file:///C:/Users/Benjamin%20Lindblom/cl-perf/docs/ml-ground-truth-pipeline.md)) before paying enterprise rates.

### 3.3 Tier 3: Coaching Platforms & Endurance Apps (White-Label Physics API)
- **Target buyers:** Mid-sized coaching platforms, endurance training apps, club/team management portals, and cycling head-unit ecosystems looking to differentiate without building an in-house GIS + meteorology + aerodynamics stack.
- **Value proposition:** A metered REST API (`POST /v1/estimate`) accepting GPX/FIT tracks + optional segment drafting metadata and returning DEM-corrected elevation, upwind terrain wind exposure, segmented power + uncertainty intervals, and 60 kg standardised scores.
- **Monetization:** Usage-based API tiers (\$199–\$2,000+/month depending on monthly route volume).

### 3.4 Tier 4: Gran Fondo / Sportive Organizers & Cycling Tourism
- **Target buyers:** Major cyclosportives (L'Étape du Tour, Marmotte, Maratona dles Dolomites, Mallorca 312, Haute Route), gravel events, and alpine cycling travel operators.
- **Value proposition:** Embeddable interactive 3D climb explorer + "pacing & time calculator" for participants ("What finish time and aero penalty should I expect at 3.2 W/kg under typical valley headwinds?").
- **Monetization:** €1,000–€5,000 per event/season white-label embed, doubling as a zero-CAC acquisition funnel for B2C users.

### 3.5 Tier 5: Sports Betting / Fantasy Analytics & Anti-Doping / Credibility Monitoring
- **Betting & fantasy:** Data providers pricing stage-win/GC odds value objective climb-form indicators and durability trends from non-power race data. Niche, high-margin, relationship-driven sales.
- **Performance credibility monitoring:** Independent watchdogs or integrity units value statistically calibrated outlier detection with transparent uncertainty bands. Small buyer pool and high reputational/legal sensitivity—better treated as an inbound opportunity after validation matures.

---

## 4. Critical Commercial Risks & Technical Constraints

### 4.1 Strava API Policy Risk (2024–2026 Clampdown)
Strava significantly tightened its API Agreement starting November 2024 and expanding through 2026:
- **Strict "Self-Only" display rule:** Third-party apps cannot display one user's Strava API data to any other user (blocking public leaderboards, shared scout/club dashboards, and cross-rider comparisons sourced via Strava's API).
- **AI/ML prohibition:** Strava explicitly bans using API-sourced data for ML/AI training, fine-tuning, evaluation, or LLM context.
- **Paid/gated developer tiers & 7-day caching caps.**

**Strategic mitigation:** Never build core ingestion or ML training on the Strava API. Instead, build native ingestion around:
1. Direct **Garmin Connect, Wahoo, Hammerhead, Coros, Suunto, and Intervals.icu** sync (for B2C self-analysis).
2. Direct **GPX/FIT file upload** (already supported).
3. Official race telemetry, licensed organizer data, and opt-in direct user uploads for ground-truth model training.

### 4.2 Map Tile, DEM & Weather Commercial Licensing
The current local prototype uses public OSM, OpenTopoMap, Esri World Imagery, and AWS Terrarium tiles intended for local dev inspection. Commercial deployment requires:
- **Basemaps & satellite:** Commercial tile provider (e.g., MapTiler, Mapbox, Stadia Maps, or self-hosted Protomaps PMTiles for vector/OSM layers).
- **DEM elevation:** AWS Open Data Terrarium / Copernicus DEM GLO-30 (openly usable commercially with proper attribution and self-hosted/CDN caching to control egress).
- **Weather:** Commercial Open-Meteo API tier (very affordable, starting ~€29–€99/mo) or self-hosted ERA5 reanalysis archive for historical race climbs.

### 4.3 Credibility & Validation Moat
In pro cycling, "estimated watts" carries skepticism because many public estimates overstate precision. `cl-perf`'s strongest commercial differentiator is **scientific honesty**:
- Publishing **error bars** (RSS parameter sensitivity + moto CFD–WT envelope) rather than false single-number precision.
- Accounting for **upwind DEM terrain wind cover** (`Sx`) rather than applying raw 10 m airport wind across sheltered mountain valleys.
- Benchmarking and publishing **validated MAE/RMSE and interval coverage** against a ground-truth power-meter dataset (see [ml-ground-truth-pipeline.md](file:///C:/Users/Benjamin%20Lindblom/cl-perf/docs/ml-ground-truth-pipeline.md)).

---

## 5. Recommended Go-To-Market & Validation Roadmap

```mermaid
flowchart LR
    P1["Phase 1: Proof & Audience\n(0-3 Months)\nPublish Race Climb Breakdowns\n+ Validation Benchmark"] --> P2["Phase 2: B2B Design Partners\n(3-6 Months)\n2-3 Media/Creator Pilots\n+ 1-2 ProTeam/Devo Scouts"]
    P2 --> P3["Phase 3: Dual-Engine SaaS\n(6-12 Months)\nB2B Media & Team Licenses\n+ Self-Serve B2C Pro-Compare"]
```

1. **Phase 1 — Build Credibility & Inbound Demand (Months 0–3):**
   - Run a public validation study on 50–100 public pro/amateur power-meter climbs comparing raw physics vs. DEM terrain wind cover vs. Strava estimated power, and publish the results transparently.
   - Publish 3D climb comparison breakdowns (short video clips + 60 kg standardised tables + wind streamline overlays) after major Spring Classics and Grand Tour mountain stages to generate organic inbound interest from both cycling media and team analysts.
2. **Phase 2 — B2B Design Partners (Months 3–6):**
   - Approach 5–10 mid-to-large cycling media outlets / YouTube analysts and 3–5 ProTeam or U23 development performance leads with a free pilot for one race block (e.g., Dauphiné / Tour de France).
   - Identify which deliverable converts fastest to paid contracts: **embeddable 3D media graphics + fast post-stage turnarounds** vs. **batch scouting API / multi-rider comparison workspace**.
3. **Phase 3 — Commercial Launch (Months 6–12):**
   - Swap dev tile/weather endpoints for commercial-licensed equivalents (MapTiler/Protomaps + commercial Open-Meteo + CDN-cached Terrarium DEM).
   - Monetize **B2B media & team seats** as the primary revenue anchor, while offering a **freemium B2C web app** (\$25–\$39/year Pro tier with direct Garmin/Wahoo/GPX upload) as a self-sustaining community and marketing flywheel.

---

## 6. Open Validation Questions to Test Next

- [ ] **Media buyer interviews:** Would 3–5 cycling content creators / editorial sites pay \$300–\$500/month during the racing season for instant 3D climb comparison clips and terrain-wind-adjusted 60 kg tables?
- [ ] **Team analyst interviews:** For U23/Junior scouting, what accuracy threshold (e.g., `< 3–4%` MAE on climbs > 6% gradient) makes GPX-based 60 kg benchmarking actionable for a ProTeam or WorldTour devo squad?
- [ ] **B2C conversion test:** Put up a simple landing page / waitlist ("Compare your climb GPX side-by-side against pros in 3D, adjusted for wind & terrain shelter") and measure upload volume and willingness to pay at \$29/year.
