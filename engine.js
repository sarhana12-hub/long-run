/* =====================================================================================
   LongRun planning engine (v2)

   Pure, DOM-free training-plan generation. Loaded by index.html as a classic script (every
   public name lands on window) and by tests/ as a CommonJS module.

   Design: an athlete model (current volume, fitness from a race result, longest recent run)
   feeds a periodization layer (volume ramp, long-run ramp, phases, taper by days-before-race)
   which feeds a workout layer (every quality session sized by TIME at its pace and capped by
   a share of the week), then a strength layer, then a validation layer (validatePlan) that
   asserts the coaching rules on the finished plan. Output shape is the plan/week/day object
   graph the UI already renders.

   Sources, by section (all recreational-runner defaults, not elite):
   - Fitness & paces: Daniels, "Daniels' Running Formula" (VDOT equations; E/M/T/I/R zones;
     T <= 10% of weekly volume, I <= lesser of 8% or 10 km, R <= 5%; long run = lesser of
     ~25-30% of weekly volume or 150 min; strides on easy days; ~1 VDOT per 6 weeks).
   - Race-time equivalence: Vickers & Vertosick 2016, BMC Sports Sci Med Rehabil 8:26
     (Riegel k=1.07 well calibrated to the half; marathon models with weekly mileage,
     coefficients in their Additional file 1). Tanda 2011 as a marathon cross-check.
   - Periodization & long runs: Pfitzinger & Douglas, "Advanced Marathoning" / "Faster Road
     Racing" (3:1 build/recovery weeks, medium-long runs, marathon-pace long runs, LT runs
     of 20-40 min).
   - Intensity distribution: Seiler (~80% of sessions easy); Hudson/Lydiard for base.
   - Taper: Bosquet et al. 2007 meta-analysis (2-3 weeks, volume -41..-60%, keep intensity
     and frequency), Mujika & Padilla 2003.
   - Strength: Blagrove et al. 2018 (meta-analysis), Beattie et al. 2014, Rønnestad & Mujika
     2014, Balsalobre-Fernández et al. 2016: heavy resistance (>=80% 1RM equivalent, 2-4 sets
     of 3-6) plus plyometrics, 2-3x/week for >=6-8 weeks improves running economy; reduce in
     the final 1-2 weeks; avoid heavy legs the day before a key run (Doma & Deakin).
   ===================================================================================== */
(function(root, factory){
  const api = factory();
  if(typeof module==='object' && module.exports){ module.exports = api; }
  else { Object.keys(api).forEach(k=>{ root[k] = api[k]; }); }
})(typeof window!=='undefined' ? window : this, function(){
'use strict';

/* ============================= constants & utils ============================= */
const KM_PER_MI = 1.609344;
const ENGINE_VERSION = 40; // bump whenever a rule change should rebuild saved plans on next load

function pad2(n){ return String(n).padStart(2,'0'); }
function uid(){ return Math.random().toString(36).slice(2,10); }
function clamp(v,lo,hi){ return Math.max(lo, Math.min(hi, v)); }
function round1(v){ return Math.round(v*10)/10; }
function fmtDate(d){ const dt = (d instanceof Date)? d : new Date(d+'T00:00:00'); return `${dt.getFullYear()}-${pad2(dt.getMonth()+1)}-${pad2(dt.getDate())}`; }
function parseDate(s){ return new Date(s+'T00:00:00'); }
function addDays(d,n){ const nd = new Date(d); nd.setDate(nd.getDate()+n); return nd; }
function daysBetween(a,b){ return Math.round((b-a)/86400000); }
function startOfWeek(d, startDow){ const nd=new Date(d); const dow=nd.getDay(); const sd=startDow||0; return addDays(nd,-((dow-sd+7)%7)); }
function todayDate(){ const n=new Date(); return new Date(n.getFullYear(),n.getMonth(),n.getDate()); }
function kmToUnit(km, unit){ return unit==='mi' ? km/KM_PER_MI : km; }
function unitToKm(v, unit){ return unit==='mi' ? v*KM_PER_MI : v; }
function fmtDist(km, unit, digits){ digits = digits==null?1:digits; return `${kmToUnit(km,unit).toFixed(digits)} ${unit}`; }
// The parts of a session as the runner reads them, to one decimal in their units, adding up
// to the day's total as shown (defect 157: 2.0 / 4.5 / 1.5 km read as 1.2 + 2.8 + 0.9 mi on a
// 5.0 mi day, so a runner who followed the text logged 4.9 mi against 5.0 planned). The main
// set and the warm-up keep their own rounding; the cool-down takes up the difference (it is
// the least prescriptive part). Without a cool-down the warm-up does.
function shownPartsFor(day, unit){
  const r1 = v => Math.round(v*10)/10;
  const wuKm = day.warmupKm>0.15 ? day.warmupKm : 0, cdKm = day.cooldownKm>0.15 ? day.cooldownKm : 0;
  const total = r1(kmToUnit(day.km, unit));
  const main = r1(kmToUnit(Math.max(0, day.km - (day.warmupKm||0) - (day.cooldownKm||0)), unit));
  let warmup = wuKm ? r1(kmToUnit(wuKm, unit)) : 0;
  let cooldown = cdKm ? r1(total - main - warmup) : 0;
  if(!cdKm && wuKm) warmup = r1(total - main);
  if(cdKm && cooldown < 0.1){ cooldown = r1(kmToUnit(cdKm, unit)); warmup = r1(total - main - cooldown); }
  return {warmup, main, cooldown, total};
}
function interp(anchors, x){
  if(x<=anchors[0][0]) return anchors[0][1];
  for(let i=0;i<anchors.length-1;i++){
    const [x0,y0]=anchors[i], [x1,y1]=anchors[i+1];
    if(x<=x1){ const t=(x-x0)/(x1-x0); return y0+t*(y1-y0); }
  }
  return anchors[anchors.length-1][1];
}
function parseDurationToSec(str){
  if(!str) return null;
  const raw = String(str).trim();
  // Digits with no colon read right to left, seconds first: 25 -> 0:25, 330 -> 3:30, 4530 -> 45:30, 12345 -> 1:23:45.
  if(/^\d+$/.test(raw)){ const s = Number(raw.slice(-2)), m = Number(raw.slice(-4,-2)||0), h = Number(raw.slice(0,-4)||0); return h*3600+m*60+s; }
  const parts = raw.split(':').map(s=>Number(s));
  if(!parts.length || parts.some(n=>isNaN(n))) return null;
  if(parts.length===1) return null;
  if(parts.length===2) return parts[0]*60+parts[1];
  if(parts.length===3) return parts[0]*3600+parts[1]*60+parts[2];
  return null;
}
function secToClock(totalSec){
  totalSec = Math.max(0, Math.round(totalSec));
  const h = Math.floor(totalSec/3600), m = Math.floor((totalSec%3600)/60), s = totalSec%60;
  if(h>0) return `${h}:${pad2(m)}:${pad2(s)}`;
  return `${m}:${pad2(s)}`;
}
function paceStr(secPerKm, unit){ const secPerUnit = unit==='mi' ? secPerKm*KM_PER_MI : secPerKm; return `${secToClock(secPerUnit)}/${unit}`; }
function speedStr(secPerKm, unit){ const secPerUnit = unit==='mi' ? secPerKm*KM_PER_MI : secPerKm; return `${(3600/secPerUnit).toFixed(1)} ${unit==='mi'?'mph':'km/h'}`; }
function paceOrSpeedStr(secPerKm, unit, fmt){ return fmt==='speed' ? speedStr(secPerKm, unit) : paceStr(secPerKm, unit); }
function circularDayDist(a,b){ const diff=Math.abs(a-b); return Math.min(diff,7-diff); }
function kmForMinutes(min, secPerKm){ return min*60/secPerKm; }
function minutesForKm(km, secPerKm){ return km*secPerKm/60; }

/* ============================= Daniels VDOT physiology ============================= */
/* VO2 (ml/kg/min) at velocity v (m/min): VO2 = -4.60 + 0.182258v + 0.000104v^2
   %VO2max sustainable for t minutes:    0.8 + 0.1894393e^(-0.012778t) + 0.2989558e^(-0.1932605t) */
function vo2FromVelocity(v){ return -4.60 + 0.182258*v + 0.000104*v*v; }
function velocityFromVO2(vo2){ const a=0.000104, b=0.182258, c=-(4.60+vo2); return (-b + Math.sqrt(b*b - 4*a*c)) / (2*a); }
function pctMaxForDurationMin(tMin){ return 0.8 + 0.1894393*Math.exp(-0.012778*tMin) + 0.2989558*Math.exp(-0.1932605*tMin); }
function vdotFromRace(distanceKm, timeSec){ const tMin = timeSec/60; const v = (distanceKm*1000)/tMin; return vo2FromVelocity(v) / pctMaxForDurationMin(tMin); }
function paceSecPerKmFromVdotPct(vdot, pct){ const v = velocityFromVO2(vdot*pct); return (1000/v)*60; }
function predictedTimeMinFromVdot(vdot, distanceKm){
  let tMin = distanceKm*4.5;
  for(let i=0;i<8;i++){ const v = velocityFromVO2(vdot*pctMaxForDurationMin(tMin)); tMin = (distanceKm*1000)/v; }
  return tMin;
}
function predictedPaceSecPerKmFromVdot(vdot, distanceKm){ return (predictedTimeMinFromVdot(vdot, distanceKm)*60)/distanceKm; }
function impliedVdotFromPace(actualPaceSecPerKm, pct){ return vo2FromVelocity(60000/actualPaceSecPerKm)/pct; }

// Daniels' zone definitions. E sits in his 59-74% band (68% is a touch easier than the 70%
// midpoint - recreational runners run easy days too fast, not too slow). T = pace you could
// race for ~60 min. I = ~97-100% VO2max (3-5 min reps). R = ~mile race pace. M = pace of the
// runner's own predicted marathon (see predictRace - the mileage-adjusted model, not the
// elite-calibrated VDOT curve, so a 30 km/week runner's M pace is honest).
const EASY_PCT = 0.68;
const THRESHOLD_PCT = pctMaxForDurationMin(60);
const INTERVAL_PCT = 0.975;
const REP_PCT = 1.04;
const LONG_VS_MARATHON = 1.12;
function paceZonesFromVdot(vdot, marathonSecOverride){
  const marathonSec = marathonSecOverride!=null ? marathonSecOverride : predictedTimeMinFromVdot(vdot, 42.195)*60;
  const easyPerKm = paceSecPerKmFromVdotPct(vdot, EASY_PCT);
  // The mileage-adjusted marathon prediction can be slower than a low-mileage runner's
  // easy pace; as a TRAINING zone M-pace still has to sit between easy and threshold.
  const marathonPerKm = Math.min(marathonSec/42.195, easyPerKm*0.95);
  return {
    easyPerKm,
    marathonPerKm,
    tempoPerKm: paceSecPerKmFromVdotPct(vdot, THRESHOLD_PCT),
    intervalPerKm: paceSecPerKmFromVdotPct(vdot, INTERVAL_PCT),
    repPerKm: paceSecPerKmFromVdotPct(vdot, REP_PCT),
    longPerKm: Math.min(easyPerKm, marathonPerKm*LONG_VS_MARATHON),
  };
}

/* ============================= race-time prediction ============================= */
/* Riegel: T2 = T1 * (D2/D1)^k. Vickers & Vertosick (2016, n=2303 recreational runners) found
   k=1.07 well calibrated from 5K up to the half marathon, but the marathon needs weekly
   mileage: their Model 1 (one prior race) and Model 2 (two prior races) below are quoted
   from the paper's Additional file 1 (distances in metres, times in seconds, mileage in
   miles/week). The classic VDOT equivalence (k ~= 1.06) is what the app used before, and it
   ran 10+ minutes fast at the marathon for half of real recreational runners. */
const VV = { k:1.07, m1:{a:0.16018617, b:0.83076202, c:0.06423826}, m2:{a:1.4510756, b:-0.23797948, c:-0.01410023} };
function riegelSec(fromKm, fromSec, toKm, k){ return fromSec*Math.pow(toKm/fromKm, k); }
function vvMarathonSecModel1(raceKm, raceSec, weeklyMiles){
  const vRiegel = 42195/riegelSec(raceKm, raceSec, 42.195, VV.k);
  const v = VV.m1.a + VV.m1.b*vRiegel + VV.m1.c*(weeklyMiles/10);
  return 42195/v;
}
function vvMarathonSecModel2(r1, r2, weeklyMiles){ // r1 shorter, r2 longer
  const kObs = Math.log(r2.sec/r1.sec)/Math.log(r2.km/r1.km);
  const k = VV.m2.a + VV.m2.b*kObs + VV.m2.c*(weeklyMiles/10);
  return r2.sec*Math.pow(42.195/r2.km, k);
}
// Tanda 2011: marathon pace (s/km) = 17.1 + 140 e^(-0.0053 K) + 0.55 P, K = km/week, P = mean
// training pace (s/km) over the 8 weeks before. Used only as a sanity cross-check in the
// prediction notes, since it needs training data the runner hasn't produced yet at setup.
function tandaMarathonSec(weeklyKm, trainingPaceSecPerKm){ return 42.195*(17.1 + 140.0*Math.exp(-0.0053*weeklyKm) + 0.55*trainingPaceSecPerKm); }

// athlete.races: [{km, sec}] (1-2 entries). Returns {sec, lowSec, highSec, basis, notes}.
// lowSec is the optimistic end. Range widths come from the spread of k across V&V's cohort
// (+-0.015 around 1.07) and from the marathon models' residual error (~4% either side).
function predictRace(athlete, targetKm){
  const races = (athlete.races||[]).filter(r=>r && r.km>0 && r.sec>0);
  if(!races.length) return null;
  const notes = [];
  const weeklyMiles = kmToUnit(athlete.weeklyKm||0, 'mi');
  // Prefer the race closest in distance to the target; the Riegel exponent drifts with
  // distance ratio, so a 10K predicts a half better than a 5K does.
  const sorted = races.slice().sort((a,b)=>Math.abs(Math.log(a.km/targetKm))-Math.abs(Math.log(b.km/targetKm)));
  const base = sorted[0];
  let sec, lowSec, highSec, basis;
  if(targetKm>=40){
    const distinct = races.length>=2 && Math.abs(races[0].km-races[1].km)>0.5;
    if(distinct){
      const [r1,r2] = races.slice().sort((a,b)=>a.km-b.km);
      sec = vvMarathonSecModel2(r1, r2, weeklyMiles); basis = 'based on your two race results and weekly mileage';
    } else {
      sec = vvMarathonSecModel1(base.km, base.sec, weeklyMiles); basis = `based on your ${base.km>=21?'half marathon':base.km>=10?'10K':'5K'} result and weekly mileage`;
    }
    lowSec = sec*0.96; highSec = sec*1.05;
  } else {
    sec = riegelSec(base.km, base.sec, targetKm, VV.k);
    lowSec = riegelSec(base.km, base.sec, targetKm, VV.k-0.015);
    highSec = riegelSec(base.km, base.sec, targetKm, VV.k+0.02);
    basis = `based on your ${base.km>=21?'half marathon':base.km>=16?'10 mile':base.km>=15?'15K':base.km>=10?'10K':'5K'} result`;
    if(Math.abs(base.km-targetKm)<0.5){ lowSec = sec*0.99; highSec = sec*1.01; basis = 'based on your result at this distance'; }
  }
  // Specificity: nobody holds predicted pace over a distance they haven't trained near.
  if(athlete.longestKm!=null && targetKm>=15 && athlete.longestKm < 0.6*targetKm){
    highSec *= 1.04;
    notes.push('Your longest recent run is well short of race distance, so the slower end of this range is the safer expectation until the long runs build up.');
  }
  return {sec, lowSec, highSec, basis, notes, paceSecPerKm: sec/targetKm};
}
// 'realistic' goal >= predicted; 'ambitious' inside the optimistic tail (up to 3% faster than
// the fast end of the range); 'beyond' further than that - the plan then trains race pace at
// the fast end of the range instead, and says so, rather than rehearsing a pace that current
// fitness can't support (Daniels: train where you are, not where you want to be).
function assessGoal(prediction, goalSec){
  if(!prediction || !goalSec) return {status:'none'};
  if(goalSec >= prediction.sec) return {status:'realistic'};
  if(goalSec >= prediction.lowSec*0.97) return {status:'ambitious'};
  return {status:'beyond', cappedSec: prediction.lowSec*0.97};
}

/* ============================= athlete model ============================= */
function raceLabelKm(km){ return km>=42 ? 'marathon' : km>=21 ? 'half marathon' : km>=16 ? '10 mile' : km>=15 ? '15K' : km>=10 ? '10K' : '5K'; }
function runsPerWeekFor(currentKm){ if(currentKm < 32) return 3; if(currentKm < 56) return 4; return 5; }
function buildAthlete(setup){
  const races = [];
  if(setup.recentDistanceKm && setup.recentTimeSec) races.push({km:setup.recentDistanceKm, sec:setup.recentTimeSec});
  if(setup.recent2DistanceKm && setup.recent2TimeSec) races.push({km:setup.recent2DistanceKm, sec:setup.recent2TimeSec});
  const weeklyKm = Math.max(0, setup.currentWeeklyKm||0);
  let vdot, vdotBasis;
  if(races.length){
    // Daniels: when two results disagree, the better (higher) VDOT is the fitness; the
    // other race was probably a bad day. But a very short race overstates endurance paces,
    // so only let a 5K win over a longer race by a small margin.
    const withVdot = races.map(r=>({...r, vdot:vdotFromRace(r.km, r.sec)}));
    withVdot.sort((a,b)=>b.vdot-a.vdot);
    vdot = withVdot[0].vdot;
    if(withVdot.length>1 && withVdot[0].km < withVdot[1].km) vdot = Math.min(vdot, withVdot[1].vdot+1.0);
    vdotBasis = 'race';
  } else {
    // No race given: a rough 5K-equivalent by weekly mileage tier, converted to VDOT.
    const tierPace = interp([[10,7.5*60],[30,6.6*60],[50,5.9*60],[80,5.3*60]], weeklyKm||20);
    vdot = vdotFromRace(5, tierPace*5); vdotBasis = 'mileage estimate';
  }
  const longestKm = setup.longestRecentRunKm>0 ? setup.longestRecentRunKm : null;
  const marathonPred = races.length ? predictRace({races, weeklyKm, longestKm}, 42.195) : null;
  const zones = paceZonesFromVdot(vdot, marathonPred ? marathonPred.sec : null);
  return {races, weeklyKm, longestKm, vdot, vdotBasis, zones, marathonSec: marathonPred ? marathonPred.sec : predictedTimeMinFromVdot(vdot,42.195)*60};
}
// Week paces from a VDOT, keeping marathon pace anchored to the athlete's mileage-adjusted
// marathon prediction (scaled with VDOT so it moves as fitness does).
function zonesForVdot(athlete, vdot){
  const marathonSec = athlete.marathonSec * (predictedTimeMinFromVdot(vdot,42.195)/predictedTimeMinFromVdot(athlete.vdot,42.195));
  return paceZonesFromVdot(vdot, marathonSec);
}
// Same thing from a saved plan (which carries a compact athlete summary), for the UI's live
// pace display and recalibration. Older plans without a summary fall back to pure VDOT.
function zonesForPlanVdot(plan, vdot){
  if(plan && plan.athlete && plan.athlete.marathonSec) return zonesForVdot(plan.athlete, vdot);
  return paceZonesFromVdot(vdot);
}
// Race-time projection for the Progress tab: scale the athlete's recorded races to the
// given VDOT (what they'd run those distances at today) and run the mileage-adjusted
// prediction from there, so the headline projection uses the same honest model as setup.
function projectRaceTime(plan, vdot, km, weeklyKmOverride){
  const a = plan && plan.athlete;
  if(a && a.races && a.races.length && a.vdot){
    const races = a.races.map(r=>({km:r.km, sec:r.sec*predictedTimeMinFromVdot(vdot, r.km)/predictedTimeMinFromVdot(a.vdot, r.km)}));
    const p = predictRace({races, weeklyKm: weeklyKmOverride!=null ? weeklyKmOverride : a.weeklyKm, longestKm:a.longestKm}, km);
    if(p) return {sec:p.sec, lowSec:p.lowSec, highSec:p.highSec};
  }
  const sec = predictedTimeMinFromVdot(vdot, km)*60;
  return {sec, lowSec:sec*0.98, highSec:sec*1.03};
}

/* ============================= workout catalogue ============================= */
const QUALITY_TYPES = ['long','tempo','intervals','hills','fartlek','overunder','progression','cruise','racepace','reps'];
const WARMUP_ELIGIBLE_TYPES = ['tempo','cruise','intervals','overunder','racepace','reps','hills'];
const STRIDES_ELIGIBLE_TYPES = ['easy','fartlek','progression'];
const STRIDES_REPS = 6;
const STRIDES_EXTRA_KM = unitToKm(0.25, 'mi');
const HILL_STRIDES_EXTRA_KM = unitToKm(0.1, 'mi');
const QUALITY_WARMUP_KM = 2.0;   // ~12-15 min easy before any hard running
const QUALITY_COOLDOWN_KM = 1.5; // ~8-10 min easy after

const TYPE_LABELS = {
  rest:'Rest', easy:'Easy Run', long:'Long Run', tempo:'Tempo', intervals:'Intervals', hills:'Hill Repeats',
  fartlek:'Fartlek', overunder:'Over/Unders', progression:'Progression Run', cruise:'Cruise Intervals',
  racepace:'Race Pace', reps:'Repetitions', race:'Race Day',
};

// A day worth protecting from added leg fatigue: the long run, or a real quality session
// (base-phase variety picks are flagged easyVariety and are intensity-neutral by design).
function isLegDemandingDay(day){ return day.type==='long' || (QUALITY_TYPES.includes(day.type) && !day.easyVariety); }
// A key session is one whose pace matters: a quality run, the race, or a long run with a
// race-pace finish. A plain easy-pace long run is not (heavy legs the day before cost it little).
function isKeySessionDay(day){ return day.type==='race' || (day.type==='long' && (day.racePaceKm||0)>0.5) || (QUALITY_TYPES.includes(day.type) && !day.easyVariety); }

// Reps/cycles for a structured session given the km of its structured BLOCK (hard work plus
// the recovery jogs between reps - everything between warm-up and cool-down). Returns the
// block distance actually consumed (structuredKm), the hard-running share (workKm), and the
// description. Shared by buildWorkoutMeta (final text) and sizeQuality (sizing).
const BLOCK_RATIO = {intervals:1.5, reps:2.0, hills:2.0, cruise:1.2};
function structuredEffort(type, blockKm, raceDistanceKm, treadmillHills){
  switch(type){
    case 'intervals':{
      // 3-5 min reps (Daniels I): pick the longest rep length whose minimum 4 reps fit the
      // budget, so a low-volume week gets 4 x 600 m rather than an oversized 4 x 1000 m.
      const options = raceDistanceKm<=10 ? [1000,800,600,400] : [1200,1000,800,600];
      const recFor = m => Math.round(m*0.5/100)*100;
      const repM = options.find(m => 4*(m+recFor(m)) <= blockKm*1000+1) || options[options.length-1];
      const recM = recFor(repM);
      const reps = clamp(Math.floor((blockKm*1000)/(repM+recM)+1e-6), 4, raceDistanceKm<=10 ? 6 : 7);
      return {structuredKm: reps*(repM+recM)/1000, workKm: reps*repM/1000, descBase:`${reps} × ${repM}m at interval pace ({pace}, about {repTime} each), jog ${recM}m easy ({easy}) between`, paceKey:'intervalPerKm'};
    }
    case 'reps':{
      const options = raceDistanceKm<=5 ? [400,300,200] : [300,200];
      const repM = options.find(m => 6*m*2 <= blockKm*1000+1) || 200;
      const reps = clamp(Math.floor((blockKm*1000)/(repM*2)+1e-6), 6, 12);
      return {structuredKm: reps*repM*2/1000, workKm: reps*repM/1000, descBase:`${reps} × ${repM}m fast and relaxed at rep pace ({pace}), walk or jog ${repM}m to recover fully between — speed and form, not a grind`, paceKey:'repPerKm'};
    }
    case 'hills':{
      const reps = clamp(Math.floor(blockKm/0.6+1e-6), 6, 10);
      const descBase = treadmillHills
        ? `${reps} hill reps of 60–90s at 6% incline and tempo pace ({pace}), flat and an easy walk to recover between each`
        : `${reps} hill reps — 60–90s strong uphill effort (about 5K effort: {pace} on the flat, slower uphill, so go by breathing; tall posture, quick steps), jog back down to recover`;
      return {structuredKm: reps*0.6, workKm: reps*0.3, descBase, paceKey: 'intervalPerKm'};
    }
    case 'overunder':{
      const cycles = clamp(Math.floor(blockKm/1.0+1e-6), 4, 8);
      return {structuredKm: cycles*1.0, workKm: cycles*1.0, descBase:`Over/unders — ${cycles} × (2 min a touch faster than threshold pace ({pace}) / 1 min a touch slower), continuous`, paceKey:'tempoPerKm'};
    }
    case 'cruise':{
      const options = [1600,1200,1000,800];
      const recFor = m => m>=1600 ? 300 : 200;
      const repM = options.find(m => 3*(m+recFor(m)) <= blockKm*1000+1) || options[options.length-1];
      const recM = recFor(repM);
      const reps = clamp(Math.floor((blockKm*1000)/(repM+recM)+1e-6), 3, 6);
      return {structuredKm: reps*(repM+recM)/1000, workKm: reps*repM/1000, descBase:`Cruise intervals — ${reps} × ${repM}m at threshold pace ({pace}), 60–90s easy jog ({easy}) between`, paceKey:'tempoPerKm'};
    }
    case 'tempo': return {structuredKm: blockKm, workKm: blockKm, descBase:'Continuous, comfortably hard at threshold pace ({pace})', paceKey:'tempoPerKm'};
    case 'racepace': return {structuredKm: blockKm, workKm: blockKm, descBase: raceDistanceKm>=40 ? 'Continuous at marathon pace ({pace}) — rehearses the rhythm, fueling and focus of race day' : 'Continuous at race pace ({pace}) — rehearses exactly what race day should feel like', paceKey:'racePerKm'};
    default: return {structuredKm: blockKm, workKm: blockKm, descBase:'', paceKey:null};
  }
}

// Description + pace keys for a day. The pace string itself is rendered live by the UI so
// unit/speed toggles and recalibrated paces stay in sync without regenerating the plan.
// Called at generation and again from the edit modal whenever a day's type/km changes.
function buildWorkoutMeta(day, raceDistanceKm){
  const raceKm = raceDistanceKm || 10;
  switch(day.type){
    case 'long':{
      const meta = {descBase:'Steady, relaxed aerobic effort at long-run pace ({pace}) — conversational start, settle into rhythm', paceKey:'longPerKm'};
      if(day.racePaceKm>0.5){
        meta.descBase = 'Easy to steady at long-run pace ({pace}) for most of it, then the final {portion} strong at race pace ({pace2})';
        meta.paceKey2 = 'racePerKm'; meta.desc2 = `final ${day.racePaceKmLabel||'portion'}`;
      }
      return meta;
    }
    case 'easy':{
      const descBase = day.easyRole==='recovery' ? 'Very easy, short recovery jog at easy pace ({pace}) — slower than feels necessary'
        : day.easyRole==='aerobic' ? 'Medium-long aerobic run at easy pace ({pace}), conversational throughout'
        : 'Conversational, easy effort ({pace})';
      return {descBase, paceKey:'easyPerKm'};
    }
    case 'tempo': case 'intervals': case 'overunder': case 'cruise': case 'racepace': case 'reps': case 'hills':{
      const warmupKm = day.warmupKm||0, cooldownKm = day.cooldownKm||0;
      const blockKm = Math.max(0, day.km - warmupKm - cooldownKm);
      const {descBase, paceKey, workKm} = structuredEffort(day.type, blockKm, raceKm, day.treadmillHills);
      return {descBase, paceKey, warmupKm, cooldownKm, qualityKm: round1(Math.min(workKm, blockKm))};
    }
    case 'fartlek':{
      if(day.easyVariety){
        // Base-phase variety: an easy run with a little rhythm in it. Short, relaxed pickups
        // around 10K effort - not a session, so it never counts as a hard day.
        const pickups = clamp(Math.round(day.km/2), 4, 6);
        return {
          descBase: `Easy run at {pace} with ${pickups} relaxed 1-minute pickups spread through the middle (around 10K effort, roughly {pace2}, smooth not strained), 2 min easy between — still an easy day`,
          paceKey: 'easyPerKm', paceKey2: 'tempoPerKm', desc2: 'pickups, roughly',
        };
      }
      const surges = clamp(Math.round(day.km/1.5), 4, 8);
      return {
        // two paces only (defect 179: "2 min easy jog between" read as a third, slower pace)
        descBase: `${surges} surges in a continuous run: each about 1–2 min quick but controlled (roughly 5K effort, {pace2}), then 2 min easy before the next. All the running between and around the surges is easy at {pace}`,
        paceKey: 'easyPerKm', paceKey2: 'intervalPerKm', desc2: 'each surge',
      };
    }
    case 'progression':{
      return day.progressionEasy
        ? {descBase:'Progression — start at an easy jog ({pace}), gradually quicken through the second half to a steady finish ({pace2}), staying comfortable the whole way', paceKey:'easyPerKm', paceKey2:'marathonPerKm', desc2:'finish'}
        : {descBase:'Progression — start easy at {pace}, gradually quicken so the final third sits at tempo effort ({pace2})', paceKey:'easyPerKm', paceKey2:'tempoPerKm', desc2:'final third'};
    }
    case 'race': return {descBase:'Goal pace effort ({pace})', paceKey:'racePerKm'};
    case 'rest': return day.strength
      ? {descBase:'No running — strength session today, plus mobility', paceKey:null}
      : {descBase:'Full rest — or easy cross-training (bike, swim, elliptical) if you want to move', paceKey:null};
    default: return {descBase:'', paceKey:null};
  }
}

/* ============================= strength ============================= */
/* Equipment-aware. Every exercise declares variants, each with the equipment it needs; the
   session picks the best variant the runner actually has and names only that. An exercise
   with no available variant drops out of its rotation; if a whole slot would empty, a
   bodyweight fallback fills it so a session never shrinks silently. Everything stays a
   familiar movement, and anything beyond the obvious carries a one-sentence how-to. */
const EQUIPMENT = [
  {id:'barbell', label:'Barbell with plates and a rack', group:'Free weights'},
  {id:'dumbbells', label:'Dumbbells', group:'Free weights'},
  {id:'kettlebell', label:'Kettlebells', group:'Free weights'},
  {id:'plates', label:'Loose weight plates you can hold', group:'Free weights'},
  {id:'bench', label:'Flat bench', group:'Furniture'},
  {id:'box', label:'Knee-high box or sturdy step', group:'Furniture'},
  {id:'pullupBar', label:'Pull-up bar', group:'Furniture'},
  {id:'dipBars', label:'Dip or parallel bars', group:'Furniture'},
  {id:'lowBar', label:'Low bar or rings at hip height', group:'Furniture'},
  {id:'miniBand', label:'Mini loop bands', group:'Bands'},
  {id:'longBand', label:'Long resistance band', group:'Bands'},
  {id:'legPress', label:'Leg press', group:'Lower-body machines'},
  {id:'hackSquat', label:'Hack squat', group:'Lower-body machines'},
  {id:'hamstringCurl', label:'Hamstring curl', group:'Lower-body machines'},
  {id:'legExtension', label:'Leg extension', group:'Lower-body machines'},
  {id:'calfStanding', label:'Standing calf raise machine', group:'Lower-body machines'},
  {id:'calfSeated', label:'Seated calf raise machine', group:'Lower-body machines'},
  {id:'hipThrustMachine', label:'Hip thrust / glute drive machine', group:'Lower-body machines'},
  {id:'backExtension', label:'Back extension bench', group:'Lower-body machines'},
  {id:'smith', label:'Smith machine', group:'Lower-body machines'},
  {id:'chestPress', label:'Chest press machine', group:'Upper-body machines'},
  {id:'shoulderPressMachine', label:'Shoulder press machine', group:'Upper-body machines'},
  {id:'seatedRow', label:'Seated row machine', group:'Upper-body machines'},
  {id:'latPulldown', label:'Lat pulldown machine', group:'Upper-body machines'},
  {id:'assistedPullup', label:'Assisted pull-up machine', group:'Upper-body machines'},
  {id:'cable', label:'Cable machine', group:'Upper-body machines'},
  {id:'armMachines', label:'Curl / triceps machines', group:'Upper-body machines'},
  {id:'stabilityBall', label:'Stability ball', group:'Extras'},
  {id:'medicineBall', label:'Medicine ball', group:'Extras'},
  {id:'trx', label:'Suspension trainer (TRX / rings)', group:'Extras'},
  {id:'sled', label:'Sled or prowler', group:'Extras'},
  {id:'vest', label:'Weighted vest', group:'Extras'},
  {id:'jumpRope', label:'Jump rope', group:'Extras'},
  {id:'hurdles', label:'Plyo boxes in several heights, or low hurdles', group:'Extras'},
];
const DEFAULT_EQUIPMENT = ['barbell','dumbbells','kettlebell','plates','bench','pullupBar','dipBars','miniBand','legPress','hamstringCurl','legExtension','smith','chestPress','shoulderPressMachine','seatedRow','latPulldown','cable'];
function equipmentSet(list){ return new Set(Array.isArray(list) ? list : DEFAULT_EQUIPMENT); }

// variants: tried in order; the first whose `needs` are all available wins. A variant with
// needs:[] is the bodyweight fallback. `how` on the base applies to every variant unless the
// variant brings its own. `unit`/`per` live on the base.
const STRENGTH_EXERCISES = {
  backSquat: {unit:'reps', how:'Feet shoulder-width, sit down and back until the thighs are about level with the floor, chest up, then drive through the whole foot to stand.', variants:[
    {needs:['barbell'], name:'Back squat', equip:'barbell across the upper back'},
    {needs:['hackSquat'], name:'Hack squat', equip:'machine', how:'Shoulders under the pads, feet mid-plate, lower until the thighs are about level, press back up without locking the knees.'},
    {needs:['smith'], name:'Smith machine squat', equip:'bar across the upper back'},
    {needs:['kettlebell'], name:'Goblet squat', equip:'one heavy kettlebell at the chest'},
    {needs:['dumbbells'], name:'Goblet squat', equip:'one heavy dumbbell at the chest'},
    {needs:[], name:'Single-leg squat to a chair', equip:'bodyweight, a chair behind you', per:'leg', how:'Stand on one leg in front of a chair, lower slowly until you just touch the seat, then stand back up without using the other foot; hold a wall or rail for balance if needed.'},
  ]},
  // Quad work that is kind to the kneecap (defect 191: the owner's weak quads and sore knees).
  // Offered as swaps among the squat-type lifts; the plan never picks them on its own.
  wallSit: {unit:'hold', how:'Back flat against a wall, feet a stride out; slide down until the knees are bent about 45-60 degrees and hold. Deeper over the weeks as it stops hurting.', variants:[
    {needs:[], name:'Wall sit', equip:'bodyweight, back against a wall', swapAmount:40, swapCue:'knees bent 45–60°, deeper as it gets easier; discomfort up to about 3/10 is fine'},
  ]},
  stepDown: {unit:'reps', per:'leg', how:'Stand on a low step on one leg; slowly lower the other heel toward the floor over about 3 seconds, knee tracking over the middle of the foot and hips level, tap, and stand back up.', variants:[
    {needs:['box'], name:'Step-down', equip:'low box, 4-8 inches', swapAmount:10, swapCue:'3 seconds down, knee over the middle of the foot, hips level'},
    {needs:[], name:'Step-down', equip:'bottom stair or a low step', swapAmount:10, swapCue:'3 seconds down, knee over the middle of the foot, hips level'},
  ]},
  spanishSquat: {unit:'reps', how:'A heavy loop band anchored low to something solid and behind both knees; lean back into it and sit down with the shins staying vertical, then stand up.', variants:[
    {needs:['longBand'], name:'Spanish squat', equip:'heavy band behind the knees', swapAmount:12, swapCue:'shins vertical, sit back into the band, slow and controlled'},
  ]},
  // Bar on the front of the shoulders: an upright squat, more quad and less lower-back load than
  // the back squat (defect 200). A swap and a pick; the plan never chooses it on its own.
  frontSquat: {unit:'reps', how:'Bar resting on the front of the shoulders, elbows high; squat down between the knees with the chest tall until the thighs are about level, then stand.', variants:[
    {needs:['barbell'], name:'Front squat', equip:'barbell in the front rack'},
  ]},
  legPress: {unit:'reps', how:'Feet shoulder-width on the plate, lower until the knees are near a right angle without the lower back peeling off the pad, then press back without locking the knees out.', variants:[
    {needs:['legPress'], name:'Leg press', equip:'machine'},
    // never the default (the two-leg press always comes first); offered as a swap (defect 176)
    {needs:['legPress'], name:'Single-leg leg press', equip:'machine, one leg at a time', per:'leg', how:'One foot in the middle of the plate, the other off to the side; lower until the knee is near a right angle with the hips staying on the seat, press back without locking the knee. Same reps on each leg, weaker leg first.'},
  ]},
  romanianDeadlift: {unit:'reps', how:'Stand tall holding the weight against the thighs, push the hips back and hinge forward with a flat back until the weight reaches mid-shin, then stand up by squeezing the glutes. The knees stay slightly bent throughout.', variants:[
    {needs:['barbell'], name:'Romanian deadlift', equip:'barbell'},
    {needs:['dumbbells'], name:'Romanian deadlift', equip:'a dumbbell in each hand'},
    {needs:['kettlebell'], name:'Kettlebell deadlift', equip:'heavy kettlebell between the feet'},
    {needs:['smith'], name:'Romanian deadlift', equip:'Smith machine bar'},
    {needs:['backExtension'], name:'Back extension', equip:'45-degree back extension bench', how:'Hips on the pad, hinge down with a flat back, then raise until the body is straight — not beyond. Hold a plate to the chest to add load.'},
    {needs:[], name:'Single-leg glute bridge', equip:'bodyweight', how:'Lie on your back, one foot flat, the other leg straight; drive the hips up through the planted heel and lower slowly.'},
  ]},
  hipThrust: {unit:'reps', how:'Upper back on a bench, feet flat, weight across the hips; drive the hips up until the body is a straight line from shoulders to knees, squeeze the glutes, lower slowly.', variants:[
    {needs:['barbell','bench'], name:'Barbell hip thrust', equip:'barbell on hips, back on a bench'},
    {needs:['hipThrustMachine'], name:'Hip thrust', equip:'hip thrust machine'},
    {needs:['smith','bench'], name:'Hip thrust', equip:'Smith bar on hips, back on a bench'},
    {needs:['dumbbells','bench'], name:'Dumbbell hip thrust', equip:'dumbbell on hips, back on a bench'},
    {needs:[], name:'Single-leg hip thrust', equip:'bodyweight, back on a chair or sofa', per:'leg', how:'Upper back on the seat edge, one foot flat on the floor, the other leg lifted; drive the hips up through the planted heel until the body is a straight line, lower slowly.'},
  ]},
  bulgarianSplitSquat: {unit:'reps', per:'leg', how:'Stand a long stride in front of a bench with the top of the rear foot resting on it; lower straight down until the front thigh is about level, then push up through the front heel.', variants:[
    {needs:['bench','dumbbells'], name:'Bulgarian split squat', equip:'dumbbells in hand'},
    {needs:['bench','kettlebell'], name:'Bulgarian split squat', equip:'a kettlebell held at the chest'},
    {needs:['bench'], name:'Bulgarian split squat', equip:'bodyweight'},
    {needs:['dumbbells'], name:'Reverse lunges', equip:'dumbbells in hand', how:'Step one foot back and lower until both knees are near right angles, then drive through the front foot to stand.'},
    {needs:[], name:'Reverse lunges', equip:'bodyweight', how:'Step one foot back and lower until both knees are near right angles, then drive through the front foot to stand.'},
  ]},
  stepUps: {unit:'reps', per:'leg', how:'Place one whole foot on the box, stand up through that leg without pushing off the floor foot, then step down under control.', variants:[
    {needs:['box','dumbbells'], name:'Weighted step-ups', equip:'knee-high box, dumbbells in hand'},
    {needs:['bench','dumbbells'], name:'Weighted step-ups', equip:'sturdy bench, dumbbells in hand'},
    {needs:['box'], name:'Step-ups', equip:'knee-high box, bodyweight'},
    {needs:['bench'], name:'Step-ups', equip:'sturdy bench, bodyweight'},
    {needs:['dumbbells'], name:'Reverse lunges', equip:'dumbbells in hand', how:'Step one foot back and lower until both knees are near right angles, then drive through the front foot to stand.'},
    {needs:[], name:'Step-ups', equip:'bodyweight, second or third stair'},
  ]},
  singleLegRDL: {unit:'reps', per:'leg', how:'Stand on one leg, hinge forward at the hip with a flat back while the free leg extends behind you, lower the weight toward the floor, then return to standing. Hold a wall if balance is the limiter.', variants:[
    {needs:['dumbbells'], name:'Single-leg Romanian deadlift', equip:'one dumbbell'},
    {needs:['kettlebell'], name:'Single-leg Romanian deadlift', equip:'one kettlebell'},
    {needs:[], name:'Single-leg Romanian deadlift', equip:'bodyweight, arms reaching forward'},
  ]},
  walkingLunges: {unit:'reps', per:'leg', how:'Step forward and lower until both knees are at about right angles, then drive through the front foot into the next step.', variants:[
    {needs:['dumbbells'], name:'Walking lunges', equip:'dumbbells in hand'},
    {needs:['kettlebell'], name:'Walking lunges', equip:'a kettlebell held at the chest'},
    {needs:[], name:'Walking lunges', equip:'bodyweight'},
  ]},
  kettlebellSwing: {unit:'reps', how:'Hinge at the hips (not a squat), hike the bell back between the legs, then snap the hips forward so the bell floats to chest height with the arms relaxed; let it swing back and repeat. Power comes from the hips, not the shoulders.', variants:[
    {needs:['kettlebell'], name:'Kettlebell swing', equip:'one kettlebell'},
    {needs:['dumbbells'], name:'Dumbbell swing', equip:'one dumbbell held by the end'},
  ]},
  calfRaiseStraight: {unit:'reps', per:'leg', how:'Rise onto the ball of the foot as high as you can, pause, then lower slowly (about three seconds) until the heel is below the step.', variants:[
    {needs:['calfStanding'], name:'Standing calf raise', equip:'machine, one leg at a time'},
    {needs:['dumbbells'], name:'Standing single-leg calf raise', equip:'on a step, rail, dumbbell optional'},
    {needs:[], name:'Standing single-leg calf raise', equip:'on a step, holding a rail'},
  ]},
  calfRaiseBent: {unit:'reps', how:'Knee bent at a right angle, raise the heel as high as possible against the weight, pause, lower slowly. Works the lower calf the standing version misses.', variants:[
    {needs:['calfSeated'], name:'Seated calf raise', equip:'machine'},
    {needs:['legPress'], name:'Calf press on the leg press', equip:'leg press, toes on the plate edge', how:'Press the plate away with the balls of the feet only, pause at full stretch, lower slowly; keep a slight knee bend throughout.'},
    {needs:['dumbbells'], name:'Seated calf raise', equip:'a dumbbell resting on the knee'},
    {needs:['kettlebell'], name:'Seated calf raise', equip:'a kettlebell resting on the knee'},
    {needs:[], name:'Seated calf raise', equip:'bodyweight, hands pressing the knee'},
  ]},
  hamstringCurl: {unit:'reps', how:'Curl the heels toward the glutes against the resistance and lower slowly.', variants:[
    {needs:['hamstringCurl'], name:'Hamstring curl', equip:'machine'},
    {needs:['stabilityBall'], name:'Stability-ball hamstring curl', equip:'stability ball', how:'Lie on your back, heels on the ball, lift the hips, then pull the ball toward you with your heels and roll it back out.'},
    {needs:[], name:'Single-leg glute bridge', equip:'bodyweight', how:'Lie on your back, one foot flat, the other leg straight; drive the hips up through the planted heel and lower slowly.'},
  ]},
  bandWalk: {unit:'reps', per:'side', how:'Mini band around the front of both feet, feet hip-width, slight knee and hip bend; step sideways keeping tension in the band and the toes pointing forward, then bring the other foot in without letting the band go slack. Easier: band just above the knees', variants:[
    // around the forefoot: the most work for the side of the hip (defect 190); above the knees
    // is the easier version, in the library entry
    {needs:['miniBand'], name:'Mini-band side steps', equip:'mini band around the forefoot'},
    {needs:[], name:'Side-lying leg raises', equip:'bodyweight', how:'Lie on your side, legs straight and stacked; lift the top leg slowly to about 45 degrees with the toes pointing forward, pause, lower.'},
  ]},
  // Hip strength for runner's knee (defect 193): the side of the hip and its rotators hold the
  // pelvis level and the knee from caving in on each stride. Swaps among the core and hip work.
  clamshell: {unit:'reps', per:'side', how:'Lie on your side, hips and knees bent, heels together; keeping the feet touching and the pelvis still, open the top knee like a clamshell, pause, lower slowly.', variants:[
    {needs:['miniBand'], name:'Clamshells', equip:'mini band above the knees', swapAmount:15, swapCue:'slow, pause at the top, pelvis still'},
    {needs:[], name:'Clamshells', equip:'bodyweight, lying on your side', swapAmount:15, swapCue:'slow, pause at the top, pelvis still'},
  ]},
  sidePlankAbduction: {unit:'reps', per:'side', how:'In a side plank on the forearm, lift the top leg about 30 cm with the knee straight and toes forward, lower slowly, keeping the hips up the whole set.', variants:[
    {needs:[], name:'Side plank with leg raise', equip:'bodyweight, on the forearm', swapAmount:8, swapCue:'hips up, toes forward, slow lift and lower'},
  ]},
  hipHike: {unit:'reps', per:'leg', how:'Stand on one leg on the edge of a step, the other leg hanging; let the free hip drop a few centimetres, then lift it level by squeezing the side of the standing hip. Knees straight; the work is at the hip.', variants:[
    {needs:[], name:'Hip hike', equip:'bottom stair or a low step', swapAmount:12, swapCue:'slow, standing knee straight, lift with the side of the hip'},
  ]},
  standingAbduction: {unit:'reps', per:'leg', how:'Stand tall side-on to the anchor, strap or band on the outer ankle; lift the leg out to the side about 30 cm with the toes forward, without leaning, and return slowly.', variants:[
    {needs:['cable'], name:'Standing hip abduction', equip:'cable ankle strap, low attachment', swapAmount:12, swapCue:'stand tall, toes forward, slow back in'},
    {needs:['miniBand'], name:'Standing hip abduction', equip:'mini band around the ankles', swapAmount:12, swapCue:'stand tall, toes forward, slow back in'},
  ]},
  // Glute max on its own, in the last part of hip extension where push-off happens (defect 195)
  cableKickback: {unit:'reps', per:'leg', how:'Strap on the ankle, low cable, facing the machine and holding it; with a slight hinge and the knee soft, push the leg straight back until the hip is fully open, squeeze the glute, return slowly. No arching of the lower back.', variants:[
    {needs:['cable'], name:'Cable kickback', equip:'cable ankle strap, low attachment', swapAmount:12, swapCue:'squeeze at the back, no arching the lower back, slow return'},
    {needs:['miniBand'], name:'Banded kickback', equip:'mini band around the ankles', swapAmount:15, swapCue:'squeeze at the back, no arching the lower back, slow return'},
  ]},
  sidePlank: {unit:'hold', per:'side', how:'On one forearm with the elbow under the shoulder, lift the hips so the body makes a straight line, and hold without letting the hips sag.', variants:[{needs:[], name:'Side plank', equip:'bodyweight'}]},
  suitcaseCarry: {unit:'reps', per:'side', how:'Carry the weight in one hand like a heavy suitcase and walk tall without leaning toward or away from it; the trunk muscles do the work of staying level.', variants:[
    {needs:['kettlebell'], name:'Suitcase carry', equip:'one heavy kettlebell'},
    {needs:['dumbbells'], name:'Suitcase carry', equip:'one heavy dumbbell'},
    {needs:['plates'], name:'Suitcase carry', equip:'one heavy plate'},
    {needs:[], name:'Side plank', equip:'bodyweight', unit:'hold', how:'On one forearm with the elbow under the shoulder, lift the hips so the body makes a straight line, and hold without letting the hips sag.'},
  ]},
  deadBug: {unit:'reps', per:'side', how:'Lie on your back with arms up and knees over hips; lower one arm and the opposite leg toward the floor while keeping the lower back pressed down, then switch.', variants:[{needs:[], name:'Dead bug', equip:'bodyweight, on your back'}]},
  plank: {unit:'hold', variants:[{needs:[], name:'Plank', equip:'bodyweight, on the forearms'}]},
  birdDog: {unit:'reps', per:'side', how:'On hands and knees, reach one arm forward and the opposite leg back until both are level with the body, hold a second, return without letting the hips tilt.', variants:[{needs:[], name:'Bird dog', equip:'bodyweight, on hands and knees'}]},
  hangingKneeRaise: {unit:'reps', how:'Hang from the bar with straight arms, lift the knees toward the chest without swinging, lower slowly.', variants:[
    {needs:['pullupBar'], name:'Hanging knee raise', equip:'pull-up bar'},
    {needs:['dipBars'], name:'Knee raise on the dip bars', equip:'dip bars, straight arms', how:'Support yourself on straight arms, lift the knees toward the chest without swinging, lower slowly.'},
    {needs:[], name:'Lying leg raises', equip:'bodyweight', how:'Lie on your back with hands under the hips, raise straight legs to vertical and lower slowly without letting the lower back arch.'},
  ]},
  pogoHops: {unit:'reps', how:'Small quick hops in place on the balls of the feet with the knees nearly straight and the ankles doing the work; think of bouncing a ball, not jumping high.', variants:[{needs:[], name:'Pogo hops', equip:'bodyweight'}]},
  // Running-specific jumps (defect 203): single-leg, forward and side to side, as a stride is.
  singleLegPogo: {unit:'reps', per:'leg', how:'Small quick hops on one foot, knee nearly straight, ankle doing the work; quiet, springy contacts.', variants:[
    {needs:[], name:'Single-leg pogo hops', equip:'bodyweight, one foot', swapAmount:10, swapCue:'quick, springy contacts, ankle stiff'},
  ]},
  skaterHops: {unit:'reps', per:'side', how:'Leap sideways from one foot to land softly on the other, hold the landing a moment with the knee over the toes, then leap back.', variants:[
    {needs:[], name:'Skater hops', equip:'bodyweight', swapAmount:6, swapCue:'stick each landing, knee over the toes'},
  ]},
  bounding: {unit:'reps', how:'Exaggerated running strides for distance: drive the knee up and push off hard, land on the forefoot under the hips, and spring straight into the next.', variants:[
    {needs:[], name:'Bounding', equip:'bodyweight, 20-30 m of open space', swapAmount:10, swapCue:'powerful push-off, tall posture; walk back to recover'},
  ]},
  broadJump: {unit:'reps', how:'From a quarter squat, swing the arms and jump forward as far as you can, landing softly on both feet with the knees bent; reset fully between reps.', variants:[
    {needs:[], name:'Broad jumps', equip:'bodyweight, open space', swapAmount:5, swapCue:'maximal intent, soft landing, full reset each rep'},
  ]},
  aSkip: {unit:'reps', per:'leg', how:'A rhythmic skip, driving one knee up to hip height with the foot under the knee, then striking down under the hips; arms swing as in running.', variants:[
    {needs:[], name:'A-skips', equip:'bodyweight, 20 m of open space', swapAmount:10, swapCue:'quick, light contacts under the hips, tall'},
  ]},
  jumpRope: {unit:'hold', how:'Light, quick hops on the balls of the feet, just high enough to clear the rope; wrists turn the rope, elbows stay in.', variants:[
    {needs:['jumpRope'], name:'Jump rope', equip:'jump rope', swapAmount:45, swapCue:'light and quick on the balls of the feet'},
  ]},
  boxJumps: {unit:'reps', how:'From a quarter squat, swing the arms and jump to land softly on the box with both feet; step down rather than jumping down.', variants:[
    {needs:['box'], name:'Box jumps', equip:'knee-high box'},
    {needs:['hurdles'], name:'Hurdle hops', equip:'low hurdles in a row', how:'Hop over each hurdle with both feet, landing softly and springing straight into the next; keep contacts quick.'},
    {needs:[], name:'Squat jumps', equip:'bodyweight', how:'Drop into a quarter squat, jump as high as you can, land softly with bent knees and reset before the next one.'},
  ]},
  benchPress: {unit:'reps', variants:[
    {needs:['dumbbells','bench'], name:'Dumbbell bench press', equip:'bench + dumbbells'},
    {needs:['barbell','bench'], name:'Barbell bench press', equip:'bench + barbell'},
    {needs:['chestPress'], name:'Chest press', equip:'machine'},
    {needs:['smith','bench'], name:'Bench press', equip:'Smith machine'},
    {needs:[], name:'Push-ups', equip:'bodyweight'},
  ]},
  pushUps: {unit:'reps', variants:[{needs:[], name:'Push-ups', equip:'bodyweight'}]},
  pullUps: {unit:'reps', how:'Hang with straight arms, pull until the chin clears the bar, lower slowly. If full pull-ups are not there yet, jump to the top and lower over three seconds, or use a band for help.', variants:[
    {needs:['pullupBar','longBand'], name:'Pull-ups', equip:'pull-up bar and a long band'},
    {needs:['pullupBar'], name:'Pull-ups', equip:'pull-up bar'},
    {needs:['assistedPullup'], name:'Assisted pull-ups', equip:'assisted pull-up machine'},
    {needs:['latPulldown'], name:'Lat pulldown', equip:'machine', how:null},
    {needs:['cable'], name:'Lat pulldown', equip:'cable machine, high attachment', how:null},
    {needs:['longBand'], name:'Band pulldown', equip:'long band anchored high', how:'Kneel facing the anchor, hold the band overhead, pull the hands down to the shoulders by squeezing the shoulder blades, return slowly.'},
    {needs:[], name:'Inverted row under a table', equip:'a sturdy table edge', how:'Lie under the edge, grip it, pull the chest up to the edge by squeezing the shoulder blades, lower slowly.'},
  ]},
  invertedRow: {unit:'reps', how:'Hang under the bar with heels on the floor and body straight, pull the chest to the bar by squeezing the shoulder blades, lower slowly. Walk the feet closer to make it easier.', variants:[
    {needs:['lowBar'], name:'Inverted row', equip:'a bar or rings at hip height'},
    {needs:['smith'], name:'Inverted row', equip:'Smith bar at hip height'},
    {needs:['trx'], name:'Suspension row', equip:'suspension trainer'},
    {needs:['seatedRow'], name:'Seated row', equip:'machine', how:null},
    {needs:['cable'], name:'Cable row', equip:'cable machine, low attachment', how:null},
    {needs:['longBand'], name:'Band row', equip:'long band anchored at chest height', how:'Sit or stand facing the anchor, pull the band to the ribs by squeezing the shoulder blades, return slowly.'},
    {needs:['dumbbells'], name:'Bent-over dumbbell row', equip:'dumbbells, hinged at the hips', how:'Hinge forward with a flat back, let the dumbbells hang, row them to the hips leading with the elbows, lower under control.'},
    {needs:[], name:'Inverted row under a table', equip:'a sturdy table edge'},
  ]},
  singleArmRow: {unit:'reps', per:'arm', how:'Flat back, dumbbell hanging below the shoulder, pull it to the hip leading with the elbow, lower under control.', variants:[
    {needs:['dumbbells','bench'], name:'Single-arm dumbbell row', equip:'dumbbell, hand and knee on a bench'},
    {needs:['dumbbells'], name:'Single-arm dumbbell row', equip:'dumbbell, other hand braced'},
    {needs:['kettlebell'], name:'Single-arm kettlebell row', equip:'kettlebell, other hand braced'},
    {needs:['seatedRow'], name:'Seated row', equip:'machine', how:null, per:null},
    {needs:['cable'], name:'Single-arm cable row', equip:'cable machine, low attachment'},
    {needs:[], name:'Inverted row under a table', equip:'a sturdy table edge', how:'Lie under the edge, grip it, pull the chest up to the edge by squeezing the shoulder blades, lower slowly.', per:null},
  ]},
  // Lats with the arms kept straight, so the biceps cannot take over (defect 177: the owner's
  // overhand pull-ups trail their neutral-grip ones by 5-6 reps, weak lats against strong arms).
  straightArmPulldown: {unit:'reps', how:'Stand facing the cable a step back, hinge forward slightly, arms straight out in front holding the bar or rope; sweep the hands down to the thighs by pulling the arms back from the shoulders, elbows staying straight, then let them rise slowly back to head height.', variants:[
    {needs:['cable'], name:'Straight-arm pulldown', equip:'cable machine, high attachment'},
    {needs:['longBand'], name:'Straight-arm pulldown', equip:'long band anchored high'},
  ]},
  shoulderPress: {unit:'reps', variants:[
    {needs:['dumbbells'], name:'Dumbbell shoulder press', equip:'dumbbells, seated or standing'},
    {needs:['shoulderPressMachine'], name:'Shoulder press', equip:'machine'},
    {needs:['barbell'], name:'Overhead press', equip:'barbell', how:'Bar at the collarbones, press straight up until the arms lock out, lower under control; keep the ribs down, no leaning back.'},
    {needs:['kettlebell'], name:'Kettlebell press', equip:'one kettlebell at a time', how:'Kettlebell racked at the shoulder, press straight up to lockout, lower under control; alternate arms.'},
    {needs:[], name:'Pike push-ups', equip:'bodyweight, hips high', how:'From a push-up position walk the feet in so the hips are high, lower the head toward the floor between the hands, press back up.'},
  ]},
  gobletSquat: {unit:'reps', how:'Hold the weight against the chest with both hands, squat down between the knees keeping the chest up, stand back up.', variants:[
    {needs:['kettlebell'], name:'Goblet squat', equip:'one kettlebell held at the chest'},
    {needs:['dumbbells'], name:'Goblet squat', equip:'one dumbbell held at the chest'},
    {needs:['plates'], name:'Goblet squat', equip:'one plate held at the chest'},
    {needs:[], name:'Bodyweight squat', equip:'bodyweight', how:null},
  ]},
  gluteBridge: {unit:'reps', variants:[{needs:[], name:'Glute bridge', equip:'bodyweight, on your back'}]},
  farmerCarry: {unit:'reps', how:'Pick up the weights, stand tall with the shoulders back, and walk at a normal pace without leaning; set them down and rest between walks.', variants:[
    {needs:['kettlebell'], name:'Farmer carry', equip:'a heavy kettlebell in each hand'},
    {needs:['dumbbells'], name:'Farmer carry', equip:'a heavy dumbbell in each hand'},
    {needs:['plates'], name:'Farmer carry', equip:'a heavy plate in each hand'},
    {needs:[], name:'Plank', equip:'bodyweight, on the forearms', unit:'hold', per:null, how:null},
  ]},
};
// Optional extras: isolation work has no running benefit, but the upper session is short and
// some runners want arms and shoulders for their own sake. Always marked optional.
const OPTIONAL_EXTRAS = {
  curls: {unit:'reps', variants:[
    {needs:['dumbbells'], name:'Dumbbell curls', equip:'dumbbells'},
    {needs:['armMachines'], name:'Curls', equip:'curl machine'},
    {needs:['cable'], name:'Cable curls', equip:'cable machine, low attachment'},
    {needs:['barbell'], name:'Barbell curls', equip:'barbell'},
  ]},
  triceps: {unit:'reps', variants:[
    {needs:['dipBars'], name:'Dips', equip:'dip bars'},
    {needs:['cable'], name:'Triceps pushdowns', equip:'cable machine, high attachment'},
    {needs:['armMachines'], name:'Triceps extensions', equip:'triceps machine'},
    {needs:['dumbbells'], name:'Overhead triceps extension', equip:'one dumbbell, both hands'},
    {needs:['bench'], name:'Bench dips', equip:'bench, feet on the floor'},
  ]},
  straightArmPulldown: {unit:'reps', how:'Stand facing the cable a step back, hinge forward slightly, arms straight out in front holding the bar or rope; sweep the hands down to the thighs by pulling the arms back from the shoulders, elbows staying straight, then let them rise slowly back to head height.', variants:[
    {needs:['cable'], name:'Straight-arm pulldown', equip:'cable machine, high attachment'},
    {needs:['longBand'], name:'Straight-arm pulldown', equip:'long band anchored high'},
  ]},
  lateralRaise: {unit:'reps', variants:[
    {needs:['dumbbells'], name:'Lateral raises', equip:'light dumbbells'},
    {needs:['cable'], name:'Cable lateral raises', equip:'cable machine, low attachment'},
  ]},
  legExtension: {unit:'reps', variants:[{needs:['legExtension'], name:'Leg extension', equip:'machine'}]},
};
// Resolve an exercise to the best variant the runner has. Returns null if none fits.
function resolveExercise(def, avail){
  if(!def) return null;
  for(const v of def.variants){
    if(v.needs.every(id=>avail.has(id))){
      return {name:v.name, equip:v.equip, unit:v.unit||def.unit, per:('per' in v) ? v.per : def.per, how:('how' in v) ? v.how : def.how, id:def._id, bodyweight: v.needs.length===0};
    }
  }
  return null;
}
Object.keys(STRENGTH_EXERCISES).forEach(k=>{ STRENGTH_EXERCISES[k]._id = k; });
Object.keys(OPTIONAL_EXTRAS).forEach(k=>{ OPTIONAL_EXTRAS[k]._id = k; });
const PRIMARY_LOWER_POOL = ['backSquat','legPress','romanianDeadlift','hipThrust','backSquat','legPress','romanianDeadlift'];
const UNILATERAL_POOL = ['bulgarianSplitSquat','stepUps','walkingLunges','stepUps','bulgarianSplitSquat'];
const POSTERIOR_POOL = ['kettlebellSwing','singleLegRDL','hamstringCurl','kettlebellSwing'];
const LOWER_CORE_POOL = ['bandWalk','sidePlank','deadBug','bandWalk','suitcaseCarry'];
const PLYO_POOL_INTRO = ['pogoHops','singleLegPogo','boxJumps','skaterHops']; // rotates week to week (defect 203)
// the amount each jump is done for in a session
const plyoAmount = ex => ex.name==='Pogo hops' ? 20 : ex.name==='Single-leg pogo hops' ? 10 : ex.name==='Skater hops' ? 6 : 5;
const PLYO_NAME_RE = /pogo hops|box jumps|squat jumps|hurdle hops|skater hops|bounding|broad jumps|a-skips|jump rope/i;
const UPPER_PUSH_POOL = ['benchPress','pushUps','shoulderPress'];
const UPPER_PULL_POOL = ['pullUps','singleArmRow','invertedRow'];
const UPPER_CORE_POOL = ['plank','deadBug','hangingKneeRaise','birdDog'];
const UPPER_CORE2_POOL = ['sidePlank','farmerCarry','suitcaseCarry'];
// Walk the pool from position i, skipping exercises with no available variant.
// taken: names already picked for this session, so a bodyweight-only plan doesn't list the
// same fallback movement twice.
// avoid: names in the neighbouring sessions this week (defect 172: the same carry on a leg
// day and the upper day after it); skipped when the pool has anything else, never forced.
function pickFromPool(pool, i, avail, taken, avoid){
  const n = pool.length;
  let first = null, chosen = null, fresh = null;
  for(let k=0;k<n;k++){ const def = STRENGTH_EXERCISES[pool[(((i+k)%n)+n)%n]]; const r = resolveExercise(def, avail); if(!r) continue; if(!first) first = r; if(taken && taken.has(r.name)) continue; if(!fresh) fresh = r; if(!avoid || !avoid.has(r.name)){ chosen = r; break; } }
  chosen = chosen || fresh || first || resolveExercise(STRENGTH_EXERCISES.gobletSquat, avail) || resolveExercise(STRENGTH_EXERCISES.plank, avail);
  if(taken && chosen) taken.add(chosen.name);
  return chosen;
}
const _used = [];
function strengthSetLine(ex, sets, amount, restSec, effort){
  _used.push(ex);
  const numSuffix = ex.per==='leg' ? '/leg' : ex.per==='arm' ? '/arm' : '';
  const nameSuffix = ex.per==='side' ? (ex.name==='Mini-band side steps' ? ' each way' : ex.name==='Suitcase carry' ? ' each hand' : ' each side') : '';
  const amountStr = ex.unit==='hold' ? `${amount}s${numSuffix}` : isCarry(ex) ? '30–40m' : `${amount}${numSuffix}`;
  const restStr = restSec>=120 ? (restSec%60===0 ? (restSec/60)+' min' : (Math.floor(restSec/60))+'–'+(Math.ceil(restSec/60))+' min') : restSec+'s';
  const restClause = sets>1 && restSec>0 ? ` Rest ${restStr} between sets.` : '';
  return `${sets}×${amountStr} ${ex.name}${nameSuffix} (${ex.equip}) — ${effort}.${restClause}`;
}
// Tiers: 'heavy' (base/build: strength + introduce plyometrics, 4-week wave of effort),
// 'maintain' (peak: fewer sets, keep the load, keep a little plyo), 'express' (shares a
// workout day: the two lifts that matter, ~20 min), 'light' (taper beyond the cutoff:
// bodyweight + a few hops), none inside the cutoff.
function lowerStrengthTierForPhase(phase, daysToRace, cutoffDays){
  const cutoff = cutoffDays!=null ? cutoffDays : 10;
  if(daysToRace!=null && daysToRace>=0 && daysToRace<=Math.max(1,cutoff)) return null;
  if(phase==='taper' || phase==='recovery') return 'light';
  if(phase==='peak') return 'maintain';
  return 'heavy';
}
// One line for the core/hip slot, phrased for what the exercise actually is.
function coreLine(core, sets, restSec, cue){
  if(core.name==='Mini-band side steps' || core.name==='Side-lying leg raises') return strengthSetLine(core, Math.max(2,sets), 15, 30, core.name==='Mini-band side steps' ? 'slow steps, toes forward, hips level, knees over the toes' : 'slow and controlled, toes forward');
  if(core.name==='Suitcase carry') return strengthSetLine(core, Math.max(2,sets), 1, 30, 'one walk per hand, stay level');
  const amt = core.unit==='hold' ? 30 : 10;
  return strengthSetLine(core, sets, amt, restSec, cue || (core.unit==='hold' ? 'hold with good form' : 'slow and controlled'));
}
function isSwing(ex){ return /swing/i.test(ex.name); }
function isCarry(ex){ return /carry/i.test(ex.name); }
// weekInBlock: 0..3 position in the running 4-week wave (3 = cutback) - effort cue and set
// count climb over three weeks then back off, the standard mesocycle shape.
function buildLowerStrengthWorkout(tier, weekIndex, weekInBlock, avail, avoid){
  avail = avail || equipmentSet();
  const wb = weekInBlock==null ? weekIndex%4 : weekInBlock;
  const taken = new Set();
  const primary = pickFromPool(PRIMARY_LOWER_POOL, weekIndex, avail, taken, avoid);
  const uni = pickFromPool(UNILATERAL_POOL, weekIndex, avail, taken, avoid);
  const post = pickFromPool(POSTERIOR_POOL, weekIndex, avail, taken, avoid);
  const core = pickFromPool(LOWER_CORE_POOL, weekIndex, avail, taken, avoid);
  const calf = resolveExercise(STRENGTH_EXERCISES.calfRaiseStraight, avail);
  const calf2 = resolveExercise(STRENGTH_EXERCISES.calfRaiseBent, avail);
  const pogo = resolveExercise(STRENGTH_EXERCISES.pogoHops, avail);
  if(tier==='light'){
    return [
      strengthSetLine(pogo, 2, 15, 45, 'springy and relaxed'),
      strengthSetLine(resolveExercise(STRENGTH_EXERCISES.gobletSquat, avail), 2, 6, 60, 'light, smooth, nothing new'),
      strengthSetLine(resolveExercise(STRENGTH_EXERCISES.gluteBridge, avail), 2, 10, 30, 'easy'),
      coreLine(core, 1, 0, 'easy, controlled'),
    ];
  }
  if(tier==='express'){
    return [
      strengthSetLine(pogo, 2, 15, 45, 'quick off the ground'),
      primary.bodyweight ? strengthSetLine(primary, 3, 8, 60, 'slow, three seconds down, 2 reps left in the tank') : strengthSetLine(primary, 3, 5, 120, 'heavy, 2–3 reps left in the tank'),
      strengthSetLine(calf, 2, 10, 45, 'slow and controlled'),
      coreLine(core, 1, 0, 'controlled'),
    ];
  }
  if(tier==='maintain'){
    return [
      strengthSetLine(pogo, 2, 20, 45, 'quick off the ground'),
      primary.bodyweight ? strengthSetLine(primary, 3, 8, 60, 'slow and controlled, 3 reps left in the tank') : strengthSetLine(primary, 3, 4, 150, 'heavy but crisp — 3 reps left in the tank; keep the load, drop the volume'),
      uni.bodyweight ? strengthSetLine(uni, 2, 10, 45, 'slow and controlled') : strengthSetLine(uni, 2, 6, 75, 'moderate, 2–3 left in the tank'),
      strengthSetLine(calf, 2, 10, 45, 'slow and controlled'),
      coreLine(core, 2, 30, 'controlled'),
    ];
  }
  const heavyRest = ex => (ex.equip && /barbell/i.test(ex.equip)) ? 150 : 120;
  if(tier==='short'){
    // The same session cut to about 25 minutes: the plyometric, the two lifts that matter,
    // calves paired with the single-leg lift (one rests while the other works), one core set.
    const plyoS = wb>=1 ? pickFromPool(PLYO_POOL_INTRO, weekIndex, avail, taken, avoid) : null;
    const rirS = wb===3 ? '3 reps left in the tank (easier week)' : wb===0 ? '3 reps left in the tank' : wb===1 ? '2 reps left in the tank' : '1–2 reps left in the tank';
    const out = [];
    if(plyoS) out.push(strengthSetLine(plyoS, 2, plyoAmount(plyoS), 60, 'maximal intent, full recovery; first while fresh'));
    out.push(primary.bodyweight ? strengthSetLine(primary, 3, 8, 60, `slow, three seconds down — ${rirS}`) : strengthSetLine(primary, 3, 5, heavyRest(primary), `heavy — ${rirS}`));
    out.push(uni.bodyweight ? strengthSetLine(uni, 2, 10, 30, 'slow and controlled; go straight to the calf raises, then rest') : strengthSetLine(uni, 2, 6, 30, 'moderate-heavy, 2 left in the tank; go straight to the calf raises, then rest'));
    out.push(strengthSetLine(calf, 2, 10, 60, 'paired with the single-leg lift; 3s down'));
    out.push(coreLine(core, 2, 30));
    return out;
  }
  // heavy
  const sets = wb===3 ? 3 : wb===0 ? 3 : 4;
  const rir = wb===3 ? '3 reps left in the tank (easier week)' : wb===0 ? '3 reps left in the tank' : wb===1 ? '2 reps left in the tank' : '1–2 reps left in the tank';
  const plyo = wb>=1 ? pickFromPool(PLYO_POOL_INTRO, weekIndex, avail, taken, avoid) : null;
  const lines = [];
  if(plyo) lines.push(strengthSetLine(plyo, wb===3 ? 2 : 3, plyoAmount(plyo), 60, 'maximal intent, full recovery — quality over quantity; do these first while fresh'));
  lines.push(primary.bodyweight ? strengthSetLine(primary, sets, 8, 60, `slow, three seconds down — ${rir}`) : strengthSetLine(primary, sets, 5, heavyRest(primary), `heavy — ${rir}`));
  lines.push(uni.bodyweight ? strengthSetLine(uni, 3, 10, 45, 'slow and controlled, 2 left in the tank') : strengthSetLine(uni, 3, 6, 75, 'moderate-heavy, 2 left in the tank'));
  lines.push(isSwing(post)
    ? strengthSetLine(post, 3, 12, 60, 'crisp and powerful, hips doing the work')
    : strengthSetLine(post, 3, post.unit==='hold'?30:8, 60, 'controlled, slow lowering'));
  lines.push(strengthSetLine(calf, 3, 10, 45, 'heavy enough that 10 is work; 3s down'));
  lines.push(strengthSetLine(calf2, 2, 15, 30, 'moderate'));
  lines.push(coreLine(core, 3, 30));
  return lines;
}
// full: the longer version for a day with no run — a second pull and a second push in a
// different pattern at higher reps, and three sets on the carry/side slot (about 35 min).
function buildUpperStrengthWorkout(variant, avail, full, avoid){
  avail = avail || equipmentSet();
  const taken = new Set();
  // The pull turns over one step slower than the push every third session, so the three
  // pulls and three pushes meet in all nine pairings, not the same three (defect 172).
  const pullAt = variant + 1 + Math.floor(variant/3);
  const pull = pickFromPool(UPPER_PULL_POOL, pullAt, avail, taken, avoid);
  const push = pickFromPool(UPPER_PUSH_POOL, variant, avail, taken, avoid);
  // The full session's second pull and push work the other plane (defect 173: a row and an
  // inverted row, then a bench press and push-ups): a row pairs with a pull-up or pulldown,
  // a horizontal press with an overhead one, and the other way round.
  const VERTICAL_PULL = ['pullUps'], HORIZONTAL_PULL = ['singleArmRow','invertedRow'];
  const VERTICAL_PUSH = ['shoulderPress'], HORIZONTAL_PUSH = ['benchPress','pushUps'];
  const otherPlane = (ex, vertical, horizontal, all, at) => !ex ? null
    : pickFromPool(vertical.includes(ex.id) ? horizontal : horizontal.includes(ex.id) ? vertical : all, at, avail, taken, avoid);
  const pull2 = full ? otherPlane(pull, VERTICAL_PULL, HORIZONTAL_PULL, UPPER_PULL_POOL, pullAt+1) : null;
  const push2 = full ? otherPlane(push, VERTICAL_PUSH, HORIZONTAL_PUSH, UPPER_PUSH_POOL, variant+1) : null;
  const core = pickFromPool(UPPER_CORE_POOL, variant, avail, taken, avoid);
  const core2 = pickFromPool(UPPER_CORE2_POOL, variant+2, avail, taken, avoid);
  const isPushUp = ex => ex.name==='Push-ups' || ex.name==='Pike push-ups';
  const pushReps = isPushUp(push) ? 12 : 8;
  const sets2 = full ? 3 : 2;
  // Pull first: upper-back strength holds posture late in a race; the press only balances it.
  const lines = [
    strengthSetLine(pull, 3, 8, 75, '1–2 reps left in the tank, squeeze the shoulder blades'),
    strengthSetLine(push, 3, pushReps, 75, 'same effort'),
  ];
  // The cue gives effort only; the weight comes from the weight box, which accounts for the
  // rep target (defect 166: "a little lighter" sat beside advice to add weight). Pull-ups and
  // inverted rows have no weight box, so they get how to make 10 reachable.
  const loadedPull = ex => /dumbbell|kettlebell|cable|pulldown|seated row|machine|barbell|assisted/i.test(ex.name+' '+(ex.equip||''));
  if(pull2 && pull2.name!==pull.name) lines.push(strengthSetLine(pull2, 3, 10, 60, loadedPull(pull2) ? '2 reps left in the tank' : '2 reps left in the tank; make it easier (a band, or feet closer) if 10 is out of reach'));
  if(push2 && push2.name!==push.name) lines.push(strengthSetLine(push2, 3, isPushUp(push2) ? 15 : 10, 60, 'same effort'));
  lines.push(strengthSetLine(core, 3, core.unit==='hold'?40:10, 30, core.unit==='hold' ? 'hold with a neutral spine' : 'slow and controlled'));
  lines.push(isCarry(core2) && core2.name==='Farmer carry' ? strengthSetLine(core2, sets2, 1, 30, 'one walk per set, tall posture') : coreLine(core2, sets2, 30, 'steady'));
  return lines;
}
function buildUpperOptional(variant, avail){
  avail = avail || equipmentSet();
  // the straight-arm pulldown comes first when the runner has a cable or band: it is the one
  // extra with a running purpose (lats for posture) and the owner's weak link (defect 177)
  const keys = ['curls','triceps','lateralRaise'];
  const picks = [];
  const sap = resolveExercise(OPTIONAL_EXTRAS.straightArmPulldown, avail); if(sap) picks.push(sap);
  for(let k=0;k<3 && picks.length<2;k++){ const r = resolveExercise(OPTIONAL_EXTRAS[keys[(variant+k)%3]], avail); if(r) picks.push(r); }
  return picks.map(ex=>strengthSetLine(ex, 2, 12, 45, ex.name==='Straight-arm pulldown' ? 'arms straight, feel it in the lats, slow on the way up' : 'moderate, 2 reps left in the tank'));
}
function buildLowerOptional(avail){
  avail = avail || equipmentSet();
  const r = resolveExercise(OPTIONAL_EXTRAS.legExtension, avail);
  return r ? [strengthSetLine(r, 2, 12, 45, 'moderate, slow lowering — easy on the knees')] : [];
}
// One-day swaps (defect 171): an exercise can be traded for another that does the same job,
// from the runner's own equipment. Families group the slots that can stand in for each
// other; a swap keeps the sets, rest and effort, and only changes the amount where the new
// exercise counts differently (per leg, a hold, a carry, or bodyweight needing more reps).
const SWAP_FAMILIES = [
  ['backSquat','frontSquat','legPress','gobletSquat','bulgarianSplitSquat','stepUps','walkingLunges','stepDown','spanishSquat','wallSit'],
  ['romanianDeadlift','hipThrust','singleLegRDL','kettlebellSwing','hamstringCurl'],
  ['calfRaiseStraight','calfRaiseBent'],
  ['pogoHops','singleLegPogo','boxJumps','skaterHops','bounding','broadJump','aSkip','jumpRope'],
  ['benchPress','pushUps','shoulderPress'],
  ['pullUps','invertedRow','singleArmRow','straightArmPulldown'],
  // hip: the side of the hip and its rotators, for a level pelvis and a straight knee (defect 193)
  ['sidePlank','bandWalk','clamshell','sidePlankAbduction','hipHike','standingAbduction','cableKickback'],
  // trunk
  ['plank','deadBug','birdDog','hangingKneeRaise','suitcaseCarry','farmerCarry'],
];
const SWAP_LINE_RE = /^(\d+)×(\S+) (.+?) \(([^)]*)\) — (.*?)\.?(?: Rest (.+?) between sets\.)?$/;
function swapBaseName(name){ return String(name).replace(/ (each side|each hand|each way)$/, ''); }
function restSecFromStr(r){
  if(!r) return 0;
  let m = r.match(/^(\d+)–(\d+) min$/); if(m) return Math.round((Number(m[1])+Number(m[2]))*30);
  m = r.match(/^(\d+) min$/); if(m) return Number(m[1])*60;
  m = r.match(/^(\d+)s$/); return m ? Number(m[1]) : 0;
}
// onlySlots: the slots to draw from in place of the line's family (used to put a logged lift
// back in its own slot when rebuilding a session).
// Optional extras swap among themselves (defect 192): arm and shoulder work for an upper
// session, quad work for a lower one.
const EXTRA_FAMILIES = [['curls','triceps','lateralRaise','straightArmPulldown'], ['legExtension','wallSit','stepDown','spanishSquat','clamshell','sidePlankAbduction','hipHike','standingAbduction','cableKickback']];
const exerciseDef = k => STRENGTH_EXERCISES[k] || OPTIONAL_EXTRAS[k];
const ALL_SLOTS = () => [...Object.keys(STRENGTH_EXERCISES), ...Object.keys(OPTIONAL_EXTRAS).filter(k=>!STRENGTH_EXERCISES[k])];
function extraSwapFamily(line){
  const m = String(line).match(SWAP_LINE_RE); if(!m) return null;
  const name = swapBaseName(m[3]);
  const slot = Object.keys(OPTIONAL_EXTRAS).find(k=>OPTIONAL_EXTRAS[k].variants.some(v=>v.name===name));
  return slot ? EXTRA_FAMILIES.find(f=>f.includes(slot)) || null : null;
}
function strengthSwapOptions(line, sessionLines, avail, onlySlots){
  avail = avail || equipmentSet();
  const m = String(line).match(SWAP_LINE_RE); if(!m) return [];
  const name = swapBaseName(m[3]);
  const slot = ALL_SLOTS().find(k=>exerciseDef(k).variants.some(v=>v.name===name && v.equip===m[4]))
    || ALL_SLOTS().find(k=>exerciseDef(k).variants.some(v=>v.name===name));
  const family = onlySlots || (slot && SWAP_FAMILIES.find(f=>f.includes(slot)));
  if(!family) return [];
  const inSession = new Set((sessionLines||[]).map(l=>{ const x = String(l).match(SWAP_LINE_RE); return x ? swapBaseName(x[3]) : null; }).filter(Boolean));
  const sets = Number(m[1]), amt = m[2], cue = m[5], rest = restSecFromStr(m[6]);
  const origHold = /^\d+s/.test(amt), origCarry = /^\d+(?:–\d+)?m$/.test(amt), origReps = origCarry ? 10 : (parseInt(amt, 10) || 0), origBody = /bodyweight/i.test(m[4]);
  const coreFamily = family.includes('plank') || family.includes('bandWalk'); // trunk or hip work
  const seen = new Set(); let out = [];
  for(const key of onlySlots ? family : [slot, ...family.filter(k=>k!==slot)]){
    const def = exerciseDef(key);
    for(const v of def.variants){
      if(!v.needs.every(id=>avail.has(id)) || v.name===name || inSession.has(v.name) || seen.has(v.name)) continue;
      seen.add(v.name);
      const ex = {name:v.name, equip:v.equip, unit:v.unit||def.unit, per:('per' in v) ? v.per : def.per, how:('how' in v) ? v.how : def.how, bodyweight: v.needs.length===0 || /bodyweight/i.test(v.equip)};
      const usedSoFar = _used.length; let newLine;
      if(coreFamily){
        // core and carries: each has its own amount and cue, as the session builder phrases them
        // the amount and cue as the session builder phrases each one, on the original sets
        const band = ex.name==='Mini-band side steps' || ex.name==='Side-lying leg raises';
        const amt = v.swapAmount || (band ? 15 : isCarry(ex) ? 1 : ex.unit==='hold' ? 30 : 10);
        const cueC = ex.name==='Mini-band side steps' ? 'slow steps, toes forward, hips level, knees over the toes' : ex.name==='Side-lying leg raises' ? 'slow and controlled, toes forward'
          : v.swapCue ? v.swapCue : ex.unit==='hold' ? 'hold with good form' : isCarry(ex) ? (ex.name==='Farmer carry' ? 'one walk per set, tall posture' : 'one walk per hand, stay level') : 'slow and controlled';
        newLine = strengthSetLine(ex, sets, amt, sets>1 ? (rest || 30) : 0, cueC);
      } else {
        let n = ex.unit==='hold' ? (origHold ? origReps : 30) : (origHold ? 10 : origReps);
        if(key==='boxJumps') n = 5; else if(key==='pogoHops') n = 20;
        const toBody = ex.bodyweight && !origBody && key!=='boxJumps' && key!=='pogoHops';
        if(ex.unit!=='hold' && toBody && n<8) n = 8;
        // bodyweight to loaded: the loaded lift's own rep range (push-ups 12 → a press for 8)
        if(ex.unit!=='hold' && origBody && !ex.bodyweight && key!=='boxJumps' && key!=='pogoHops') n = n>=15 ? 10 : n>10 ? 8 : n;
        if(v.swapAmount) n = v.swapAmount;
        const effort = v.swapCue ? v.swapCue : toBody ? cue.replace(/^heavy( but crisp)?\s*—\s*/, 'slow, three seconds down — ').replace(/^moderate-heavy, /, 'slow and controlled, ') : cue;
        // heavy rest follows the builder: barbell lifts 2–3 min, other heavy lifts 2 min
        const heavyRest = (rest===120 || rest===150) ? (/barbell/i.test(ex.equip) ? 150 : 120) : rest;
        // the knee-friendly quad work keeps its own short rest, whatever it replaces
        newLine = strengthSetLine(ex, sets, n, (toBody || v.swapCue) ? Math.min(rest || 60, 60) : heavyRest, effort);
      }
      _used.length = usedSoFar;
      // single- versus two-leg only means something among the leg lifts (squat and hinge families)
      const legLift = SWAP_FAMILIES[0].includes(key) || SWAP_FAMILIES[1].includes(key);
      out.push({line:newLine, name:ex.name, equip:ex.equip, how:ex.how||null, singleLeg: legLift && ex.per==='leg', bodyweight: !!ex.bodyweight, machine: /machine/i.test(ex.equip), slot:key});
    }
  }
  if(onlySlots) return out;
  // every movement in the family gets a place before any one fills the list: the first three
  // of the exercise's own movement and two of each other, then the rest in order
  const firstPass = [], counts = {};
  out.forEach(o=>{ counts[o.slot] = (counts[o.slot]||0)+1; if(counts[o.slot] <= (o.slot===slot ? 3 : 2)) firstPass.push(o); });
  out = [...firstPass, ...out.filter(o=>!firstPass.includes(o))];
  // up to eight of each kind, in order, so neither kind is cut off
  const cap = 8;
  const two = out.filter(o=>!o.singleLeg).slice(0, cap), one = out.filter(o=>o.singleLeg).slice(0, 8);
  return out.filter(o=>two.includes(o) || one.includes(o));
}
const STRENGTH_TIME_MIN = {heavy:40, short:25, maintain:28, express:20, light:15, upper:22, upperFull:35};
// Load is set by effort, not by a number the app can't know: "N reps left in the tank"
// means the set ends N reps before you would fail. These notes tell a runner how to pick a
// weight the first time and when to add to it.
const STRENGTH_LOAD_NOTE = {
  heavy: 'How heavy: for the main lift, pick a weight where the last rep of each set is hard but you could still do the stated number more. First time, start light and add a little each session until that is true. When you finish every set with reps to spare, add about 5% (the next dumbbell up, or 5 lb / 2.5 kg a side on a bar) next time. If you cannot complete the reps, drop back.',
  maintain: 'How heavy: keep the weights you were using in the build weeks — the sets are fewer, not lighter. Nothing new, nothing to failure.',
  express: 'How heavy: same weights as your full lower session; this is the short version, done after the run.',
  light: 'How heavy: bodyweight or very light. The aim is to stay sharp, not to build anything this close to the race.',
  bodyweight: 'No weights: make each rep slow (three seconds down) and stop with 2 reps left in the tank. When a set of 12 feels easy, move to the single-leg version or slow it down further.',
  upper: 'How heavy: pick a weight where the last rep or two of each set is hard but clean. Add a little when all sets feel comfortable. Hold the planks until form starts to slip, not until collapse.',
};

// Decide which days of an already-typed week carry strength, and what focus.
const LONG_RUN_REAL_MIN = 75; // below this a long run loads the legs like an easy one
function placeStrengthDays(days, strengthDows, strengthPerWeek, phase, weekIndex, opts){
  opts = opts||{};
  days.forEach(d=>{ d.strength=false; d.strengthFocus=null; d.strengthExpress=false; d.strengthAfterRun=false; d.strengthOrdinal=undefined; d.strengthExercises=undefined; d.strengthTimeMin=undefined; });
  let want = strengthPerWeek==null ? 2 : strengthPerWeek;
  if(phase==='taper' && !opts.trainThrough) want = Math.min(want, 1);
  else if(phase==='peak' && !opts.trainThrough) want = Math.min(want, 2);
  if(want<=0){ refreshStrengthWorkouts(days, phase, weekIndex, opts); return; }
  const n = days.length;
  const hard = i => isLegDemandingDay(days[i]) || days[i].type==='race';
  const cutoff = opts.strengthCutoffDays!=null ? opts.strengthCutoffDays : 10;
  const usable = i => { const d = days[i]; return d.type!=='race' && !(d.daysToRace!=null && d.daysToRace>=0 && d.daysToRace<=Math.max(1,cutoff)) && !(d.daysToRace!=null && d.daysToRace<0); };
  // Lower body goes on an easy run day first (ideally the recovery run after the long run),
  // then on a rest day, and only then on a hard day after the run - the owner's order: leg
  // days are never dropped, and an empty day beats stacking strength onto a run day. Never
  // the day before a key session (Doma & Deakin: running is still impaired the day after
  // heavy legs); the day before a plain long run is allowed but ranks lower.
  const lowerScore = i => {
    const d = days[i], next = days[(i+1)%n];
    if(!usable(i) || d.type==='long' || isKeySessionDay(next)) return null;
    let sc = 0;
    if(hard(i)) sc -= 6;
    if(d.type==='rest') sc -= 1.5; // an empty day: below a clean easy run, well above a hard day
    // allowed before a plain long run (owner decision), but a day with rest after it is
    // better - for a long run of 75 minutes or more. A shorter one is an easy hour, no harder
    // the day after legs than any easy run (owner, defect 178).
    if(next.type==='long' && !(opts.longPerKm && minutesForKm(next.km, opts.longPerKm) < LONG_RUN_REAL_MIN)) sc -= 1;
    if(d.type==='easy' || d.easyVariety) sc += 2;
    if(d.easyRole==='recovery') sc += 1;
    if(d.easyRole==='aerobic') sc -= 1.5; // medium-long run: a plain easy day is the better home for heavy legs
    if(strengthDows && strengthDows.includes(d.dow)) sc += 0.5;
    return sc;
  };
  // Upper body/core is light on the legs: rest days first, then the day before a quality
  // session, then any easy day. Never the long run.
  const upperScore = i => {
    const d = days[i];
    if(!usable(i) || d.type==='long') return null;
    let sc = 0;
    if(d.type==='rest') sc += 3;
    if(d.type==='easy' || d.easyVariety) sc += 1;
    if(hard(i)) sc -= 3;
    return sc;
  };
  const chosen = [];
  const taken = i => chosen.some(c=>c.i===i);
  const lowerOk = i => !chosen.some(c=>c.focus==='lower' && circularDayDist(days[c.i].dow, days[i].dow)<2);
  const bestLower = () => { let b=null; for(let i=0;i<n;i++){ if(taken(i) || !lowerOk(i)) continue; const sc=lowerScore(i); if(sc==null) continue; if(!b || sc>b.sc) b={i, sc}; } return b; };
  const bestUpper = () => { let b=null; for(let i=0;i<n;i++){ if(taken(i)) continue; const sc=upperScore(i); if(sc==null) continue; if(!b || sc>b.sc) b={i, sc}; } return b; };
  // Leg sessions first - that's the work with the running-economy evidence. Two of them are
  // chosen as a pair (best combined score, at least 48 h apart) so two clean easy days beat
  // one clean day plus a hard day.
  const cands = []; for(let i=0;i<n;i++){ const sc=lowerScore(i); if(sc!=null) cands.push({i, sc}); }
  let bestPair = null;
  if(want>=2){ cands.forEach(x=>cands.forEach(y=>{ if(x.i>=y.i || circularDayDist(days[x.i].dow, days[y.i].dow)<2) return; const t=x.sc+y.sc; if(!bestPair || t>bestPair.t) bestPair={x, y, t}; })); }
  // opts.maxLower: a cap on leg sessions (a recovery plan: none in its first week, one in its
  // second, defect 183)
  const maxLower = opts.maxLower!=null ? opts.maxLower : 2;
  if(bestPair && maxLower>=2){ chosen.push({i:bestPair.x.i, focus:'lower'}); chosen.push({i:bestPair.y.i, focus:'lower'}); }
  else if(maxLower>=1){ const first = bestLower(); if(first) chosen.push({i:first.i, focus:'lower'}); }
  while(chosen.length < want){
    const lowerCount = chosen.filter(c=>c.focus==='lower').length;
    const l = lowerCount<Math.min(2, maxLower) ? bestLower() : null;
    const u = bestUpper();
    if(!l && !u) break;
    if(l) chosen.push({i:l.i, focus:'lower'});
    else chosen.push({i:u.i, focus:'upper'});
  }
  chosen.forEach((c,k)=>{ const d=days[c.i]; d.strength=true; d.strengthFocus=c.focus; d.strengthExpress = false; d.strengthAfterRun = c.focus==='lower' && hard(c.i); d.strengthOrdinal=k; });
  refreshStrengthWorkouts(days, phase, weekIndex, opts);
}
// After a manual swap/edit: a lower-body session that now sits the day before a hard run
// (or on the long run) flips to upper/core; an upper session on a clean slot stays upper
// (the runner chose where to put it).
function recomputeStrengthFocus(days){
  const n = days.length;
  days.forEach((day,i)=>{
    if(!day.strength){ day.strengthFocus=null; day.strengthFocusPinned=false; return; }
    const next = days[(i+1)%n];
    const beforeHard = isKeySessionDay(next);
    if(day.strengthFocusPinned && (day.strengthFocus==='upper' || day.strengthFocus==='lower')){ /* chosen by hand in the editor */ }
    else if(beforeHard || day.type==='long') day.strengthFocus = 'upper';
    else if(!day.strengthFocus) day.strengthFocus = 'lower';
    day.strengthExpress = false; day.strengthAfterRun = day.strengthFocus==='lower' && isLegDemandingDay(day);
  });
}
// Attaches exercise content to every strength day for the runner's equipment
// (opts.equipment, defaulting to DEFAULT_EQUIPMENT). Called at generation and after any
// edit, swap, or equipment change.
// A past day the runner trained on whose session the plan no longer holds (defect 175: an
// edit wiped by a rebuild): rebuilt from the weights logged that day. The logged exercises
// say whether it was a lower or upper session and are put back in their own slots; the
// rest of the session is the app's match for that day. Returns the rebuilt day.
function rebuildLoggedSession(day, loggedNames, phase, weekIndex, opts){
  opts = opts||{};
  const avail = equipmentSet(opts.equipment);
  const slotOf = n => Object.keys(STRENGTH_EXERCISES).find(k=>STRENGTH_EXERCISES[k].variants.some(v=>v.name===n));
  const lowerSlots = new Set([...SWAP_FAMILIES[0], ...SWAP_FAMILIES[1], ...SWAP_FAMILIES[2], ...SWAP_FAMILIES[3]]);
  const focus = loggedNames.some(n=>lowerSlots.has(slotOf(n))) ? 'lower' : 'upper';
  const d = {...day, strength:true, strengthFocus:focus, strengthFocusPinned:true};
  refreshStrengthWorkouts([d], phase, weekIndex, {...opts, fromDate:null, rebuildDates:new Set([d.date])});
  const lines = d.strengthExercises.slice();
  const nameOf = l => { const m = String(l).match(SWAP_LINE_RE); return m ? swapBaseName(m[3]) : null; };
  // the slot a lift fills in a session: its own pool first (a logged back squat replaces the
  // main lift, not the single-leg one), then anything in its family
  const POOLS = [PRIMARY_LOWER_POOL, UNILATERAL_POOL, POSTERIOR_POOL, LOWER_CORE_POOL, PLYO_POOL_INTRO, UPPER_PULL_POOL, UPPER_PUSH_POOL, UPPER_CORE_POOL, UPPER_CORE2_POOL];
  const poolOf = n => POOLS.find(p=>p.includes(slotOf(n)));
  for(const n of loggedNames){
    if(lines.some(l=>nameOf(l)===n) || !slotOf(n)) continue;
    const free = i => !loggedNames.includes(nameOf(lines[i])); // never displace another logged lift
    const idx = lines.map((l,i)=>i).filter(free);
    const samePool = idx.filter(i=>poolOf(nameOf(lines[i]))===poolOf(n));
    let o = null, at = -1;
    for(const i of samePool){ o = strengthSwapOptions(lines[i], lines, avail, [slotOf(n)]).find(x=>x.name===n); if(o){ at = i; break; } }
    if(!o) for(const i of idx){ const fam = SWAP_FAMILIES.find(f=>f.includes(slotOf(nameOf(lines[i])))); o = fam ? strengthSwapOptions(lines[i], lines, avail, fam).find(x=>x.name===n) : null; if(o){ at = i; break; } }
    if(o){ lines[at] = o.line; if(o.how) d.strengthHowTo = [...(d.strengthHowTo||[]).filter(h=>h.name!==n), {name:n, how:o.how}]; }
  }
  d.strengthExercises = lines;
  d.strengthRestored = true;
  return d;
}
// What job a lower-body line does in its session, for the swap menu (defect 176): 'main' is
// the session's heavy lift, 'single' its one-leg work; null for anything else.
function strengthSlotRole(line){
  const m = String(line).match(SWAP_LINE_RE); if(!m) return null;
  const name = swapBaseName(m[3]);
  const slot = Object.keys(STRENGTH_EXERCISES).find(k=>STRENGTH_EXERCISES[k].variants.some(v=>v.name===name && v.equip===m[4]))
    || Object.keys(STRENGTH_EXERCISES).find(k=>STRENGTH_EXERCISES[k].variants.some(v=>v.name===name));
  return PRIMARY_LOWER_POOL.includes(slot) ? 'main' : UNILATERAL_POOL.includes(slot) ? 'single' : null;
}
// Minutes a session takes, from its own lines: each set's work (about 4 s a rep, the hold, or
// a walk; twice for one side at a time) plus 30 s to set up, and the rest between sets. Matches
// the plan's own session times to within about 10% (defect 199).
function strengthMinutes(lines){
  const sec = (lines||[]).reduce((t,l)=>{
    const m = String(l).match(SWAP_LINE_RE); if(!m) return t;
    const sets = Number(m[1]), a = m[2], two = /\/(leg|arm)$/.test(a) || / (each side|each hand|each way)$/.test(m[3]);
    let w = /^\d+s/.test(a) ? parseInt(a,10) : /m$/.test(a) ? 40 : (parseInt(a,10)||10)*4;
    if(two) w *= 2;
    return t + sets*(w+30) + (sets-1)*restSecFromStr(m[6]);
  }, 0);
  return Math.round(sec/60);
}
// A session built on request (defect 184): focus 'lower' | 'upper' | 'full', length 15 | 25 |
// 40 minutes, intensity 'light' | 'maintain' | 'full'. Built from the same pieces as the plan's
// own sessions; returns {lines, tier, timeMin, howTo}.
function buildCustomStrength(choice, variant, avail, avoid){
  avail = avail || equipmentSet();
  const {focus, length, intensity} = choice;
  const lowerTier = intensity==='light' ? 'light' : intensity==='maintain' ? 'maintain' : length<=15 ? 'express' : length<=25 ? 'short' : 'heavy';
  // light upper body: the same lifts, two sets each, easier effort
  const lighten = l => l.replace(/^3×/, '2×').replace(/— (1–2 reps|2 reps|same effort)[^.]*/, '— easy, 3 reps left in the tank');
  _used.length = 0;
  let lines, tier, timeMin;
  if(focus==='lower'){
    lines = buildLowerStrengthWorkout(lowerTier, variant, 1, avail, avoid); // a mid-block week: no "easier week" wording
    tier = lowerTier; timeMin = STRENGTH_TIME_MIN[lowerTier];
  } else if(focus==='upper'){
    const full = length>=40 && intensity!=='light';
    lines = buildUpperStrengthWorkout(variant, avail, full, avoid);
    if(intensity==='light') lines = lines.map(lighten);
    if(length<=15) lines = lines.slice(0, 3);
    tier = intensity==='light' ? 'light' : intensity==='maintain' ? 'maintain' : 'heavy';
    timeMin = length<=15 ? 15 : full ? STRENGTH_TIME_MIN.upperFull : STRENGTH_TIME_MIN.upper;
  } else {
    // Full body (defect 199: 40 minutes was not enough for both halves): exercises are added in
    // order of importance until the session fills the chosen length (up to 60 minutes): the main
    // leg lift, a pull, a push, the single-leg lift, a hinge or swing, a second pull and push in
    // the other plane, calves, core, a carry, then jumps (placed first when they make it in).
    const loTier = intensity==='light' ? 'light' : intensity==='maintain' ? 'maintain' : 'heavy';
    const lo = buildLowerStrengthWorkout(loTier, variant, 1, avail, avoid);
    let up = buildUpperStrengthWorkout(variant, avail, true, avoid);
    if(intensity==='light') up = up.map(lighten);
    const nameOf = l => String(l).split(' (')[0];
    const isPlyo = l => PLYO_NAME_RE.test(nameOf(l)), isCalf = l => /calf/i.test(nameOf(l));
    const isCore = l => /Plank|Dead bug|Bird dog|Side plank|side steps|leg raises|Glute bridge/i.test(nameOf(l));
    const unpair = l => l.replace(/; go straight to the calf raises, then rest/, '').replace(/ Rest 30s between sets\.$/, ' Rest 75s between sets.');
    const loMain = lo.filter(l=>!isPlyo(l) && !isCalf(l) && !isCore(l) && !/carry/i.test(nameOf(l))).map(unpair);
    const upLifts = up.filter(l=>!isCore(l) && !/carry/i.test(l)), upCore = up.filter(l=>isCore(l)), carry = up.find(l=>/carry/i.test(l));
    // the lighter leg sessions have no hinge or hip work: take them from the full session, on 2 sets
    const heavyLo = loTier==='heavy' ? lo : buildLowerStrengthWorkout('heavy', variant, 1, avail, avoid).map(l=>l.replace(/^\d+×/, '2×'));
    if(!loMain[2] && loTier!=='light'){ const post = heavyLo.find(l=>/swing|Romanian|Hamstring curl|bridge|Back extension/i.test(nameOf(l)) && !loMain.includes(l)); if(post) loMain[2] = post; }
    const hip = heavyLo.find(l=>/side steps|Side-lying|Side plank|Clamshells/i.test(nameOf(l)));
    const seenN = new Set();
    const order = [loMain[0], upLifts[0], upLifts[1], loMain[1], loMain[2], upLifts[2], upLifts[3], lo.find(isCalf), upCore[0], carry, hip, lo.find(isPlyo)]
      .filter(Boolean).filter(l=>{ const n = String(l).match(SWAP_LINE_RE); const k = n ? swapBaseName(n[3]) : l; if(seenN.has(k)) return false; seenN.add(k); return true; });
    const picked = [];
    for(const l of order){ const next = [...picked, l]; if(picked.length < 3 || strengthMinutes(next) <= length + 2) picked.push(l); }
    const plyo = picked.find(isPlyo);
    lines = plyo ? [plyo, ...picked.filter(l=>l!==plyo)] : picked;
    tier = loTier; timeMin = Math.max(10, Math.round(strengthMinutes(lines)/5)*5);
  }
  const seen = new Set(), howTo = [];
  _used.forEach(ex=>{ if(ex.how && !seen.has(ex.name) && lines.some(l=>l.includes(' '+ex.name))){ seen.add(ex.name); howTo.push({name:ex.name, how:ex.how}); } });
  _used.length = 0;
  const loadNote = focus==='upper' ? STRENGTH_LOAD_NOTE.upper : (STRENGTH_LOAD_NOTE[tier] || STRENGTH_LOAD_NOTE.heavy);
  return {lines, tier, timeMin, howTo, loadNote};
}
// The warm-up for a strength session (defect 186), shaped by the session itself:
//  - general: easy cardio to raise muscle temperature, skipped straight after a run (the run did it)
//  - movement prep: dynamic, not long static holds (static holds over about a minute per muscle
//    can cut force and power for a while; short dynamic work does not)
//  - ramp-up sets on the first heavy lift, building to the working weight
//  - a few easy hops before plyometrics
// focus 'lower' | 'upper' | 'full'; tier as the session's. afterRun: true when a run is logged
// that day, 'maybe' when one is planned but not logged yet (defect 205: the warm-up said "your run
// was the general warm-up" on days with no run, and for workouts built apart from the plan).
function strengthWarmup(lines, focus, tier, afterRun, avail){
  avail = avail || equipmentSet();
  const parsed = (lines||[]).map(l=>{ const m = String(l).match(SWAP_LINE_RE); return m ? {name: swapBaseName(m[3]), equip: m[4], amount: m[2]} : null; }).filter(Boolean);
  const light = tier==='light';
  const steps = []; let minutes = 0;
  if(afterRun===true){ steps.push({k:'General', t:"Your run was the general warm-up. If more than an hour has passed since, add 3–5 min of easy cardio first."}); }
  else if(afterRun==='maybe'){ steps.push({k:'General', t: `If you have just run, that was your general warm-up. If not, ${light ? '3–5' : '5'} min of easy cardio (bike, rower or a light jog) until you are warm.`}); minutes += light ? 4 : 5; }
  else { steps.push({k:'General', t: light ? '3–5 min of easy cardio (brisk walk, bike or rower) until you feel warm.' : '5 min of easy cardio (bike, rower or a light jog), building gradually until you are warm and breathing a little harder.'}); minutes += light ? 4 : 5; }
  const band = avail.has('miniBand') || avail.has('longBand');
  const legs = ['Leg swings, front to back and side to side, 10 each leg', 'Walking lunges with an overhead reach, 5 each leg', 'Bodyweight squats, 10, slow', 'Glute bridges, 10'];
  const arms = ['Arm circles, 10 each way', band ? 'Band pull-aparts, 15' : 'Shoulder blade squeezes, 15', 'Push-ups with hands on a bench, 8', 'Cat-cow, 6 slow'];
  const prep = focus==='upper' ? arms : focus==='full' ? [legs[0], legs[1], legs[2], arms[0], arms[1]] : legs;
  steps.push({k:'Movement prep', items: prep, t:'Keep it moving; save long stretches for after.'}); minutes += light ? 3 : 4;
  const plyo = parsed.find(p=>PLYO_NAME_RE.test(p.name));
  if(plyo && !light){ steps.push({k:'Before the jumps', t: /Pogo hops|Jump rope/.test(plyo.name) ? 'Two easy sets of 10 small pogo hops at half effort.' : `Two or three practice ${plyo.name.toLowerCase()} at half height and effort.`}); minutes += 2; }
  if(!light){
    const loaded = p => !/bodyweight|band/i.test(p.equip) && !/Pogo|jumps|hops|Plank|Dead bug|Bird dog|Side plank|carry|Wall sit|Step-down/i.test(p.name);
    const first = parsed.find(loaded);
    if(first){
      const heavy = focus!=='upper' && /^\d+$/.test(first.amount) && Number(first.amount)<=6;
      steps.push({k:`Ramp up: ${first.name}`, t: heavy
        ? 'Build to your working weight in three sets: 8 easy reps with the empty bar or a light weight, 5 at about half your working weight, 3 at about three-quarters. A short rest between, then about a minute before your first working set.'
        : 'One lighter set of 6–8 at about half your working weight, then start.'});
      minutes += heavy ? 6 : 2; // three sets with plate changes and a minute before the first working set
      if(focus!=='lower'){
        const second = parsed.slice(parsed.indexOf(first)+1).find(loaded);
        if(second) { steps.push({k:`Ramp up: ${second.name}`, t:'One lighter set of 6–8 at about half your working weight.'}); minutes += 2; }
      }
    }
  }
  return {minutes, steps};
}
// Any exercise, by what it works (defect 196): for swapping in something else entirely, or
// adding an exercise to a session. Each lists the best version the runner's equipment allows.
const EXERCISE_CATEGORIES = [
  {id:'glutes', label:'Glutes & hips', slots:['hipThrust','gluteBridge','cableKickback','kettlebellSwing','clamshell','sidePlankAbduction','hipHike','standingAbduction','bandWalk']},
  {id:'quads', label:'Quads & single-leg', slots:['backSquat','frontSquat','legPress','gobletSquat','bulgarianSplitSquat','stepUps','walkingLunges','stepDown','spanishSquat','wallSit','legExtension']},
  {id:'hams', label:'Hamstrings', slots:['romanianDeadlift','singleLegRDL','hamstringCurl']},
  {id:'calves', label:'Calves', slots:['calfRaiseStraight','calfRaiseBent']},
  {id:'jumps', label:'Jumps', slots:['pogoHops','singleLegPogo','skaterHops','bounding','broadJump','aSkip','jumpRope','boxJumps']},
  {id:'core', label:'Core', slots:['plank','deadBug','birdDog','hangingKneeRaise','sidePlank','suitcaseCarry','farmerCarry']},
  {id:'upper', label:'Upper body', slots:['pullUps','invertedRow','singleArmRow','straightArmPulldown','benchPress','pushUps','shoulderPress','curls','triceps','lateralRaise']},
];
function exerciseMenu(avail, excludeNames){
  avail = avail || equipmentSet(); const ex = excludeNames || new Set();
  return EXERCISE_CATEGORIES.map(c=>({id:c.id, label:c.label, items: c.slots.map(k=>{ const def = exerciseDef(k); const r = def && resolveExercise(def, avail); return r && !ex.has(r.name) ? {slot:k, name:r.name, equip:r.equip} : null; }).filter(Boolean)})).filter(c=>c.items.length);
}
// A line for any exercise with amounts and effort that suit it, on the given number of sets.
function lineForExercise(slot, sets, avail, chosen){
  avail = avail || equipmentSet();
  const def = exerciseDef(slot); const r = chosen || (def && resolveExercise(def, avail)); if(!r) return null;
  const v = def.variants.find(x=>x.name===r.name && x.equip===r.equip) || {};
  const ex = {...r, bodyweight: r.bodyweight || /bodyweight/i.test(r.equip)};
  let amt, cue, rest;
  if(slot==='pogoHops'){ amt = 20; cue = 'quick off the ground'; rest = 60; }
  else if(slot==='boxJumps'){ amt = 5; cue = 'maximal intent, full recovery'; rest = 60; }
  else if(v.swapAmount){ amt = v.swapAmount; cue = v.swapCue; rest = 45; }
  else if(ex.unit==='hold'){ amt = 30; cue = 'hold with good form'; rest = 30; }
  else if(isCarry(ex)){ amt = 1; cue = ex.name==='Farmer carry' ? 'one walk per set, tall posture' : 'one walk per hand, stay level'; rest = 30; }
  else if(/calf/i.test(ex.name)){ amt = /press|Seated/.test(ex.name) ? 15 : 10; cue = 'slow, 3 seconds down'; rest = 45; }
  else if(ex.bodyweight){ amt = 10; cue = 'slow and controlled'; rest = 45; }
  else if(ex.per){ amt = 10; cue = 'controlled, 2 reps left in the tank'; rest = 60; }
  // barbell squats, deadlifts, thrusts and presses: the heavy strength range
  else if(/barbell|bar across|front rack/i.test(ex.equip) && !/curl/i.test(ex.name)){ amt = 5; cue = 'heavy — 2 reps left in the tank'; rest = 150; }
  else { amt = 8; cue = '2 reps left in the tank'; rest = 90; }
  const usedSoFar = _used.length; const line = strengthSetLine(ex, sets, amt, sets>1 ? rest : 0, cue); _used.length = usedSoFar;
  return {line, name: ex.name, how: ex.how || null};
}
// ---- Build your own workout (defect 201) ----
// What each movement does, for search and for checking a workout is well rounded.
const EXERCISE_ROLES = {
  backSquat:['quad'], frontSquat:['quad'], legPress:['quad'], gobletSquat:['quad'], wallSit:['quad'], spanishSquat:['quad'], legExtension:['quad'],
  bulgarianSplitSquat:['single','quad'], stepUps:['single','quad'], walkingLunges:['single','quad'], stepDown:['single','quad'],
  romanianDeadlift:['hinge'], singleLegRDL:['hinge','single'], hipThrust:['hinge'], gluteBridge:['hinge'], kettlebellSwing:['hinge'], hamstringCurl:['hinge'], cableKickback:['hinge','hip'],
  bandWalk:['hip'], clamshell:['hip'], sidePlankAbduction:['hip','core'], hipHike:['hip'], standingAbduction:['hip'], sidePlank:['core','hip'],
  calfRaiseStraight:['calf'], calfRaiseBent:['calf'], pogoHops:['plyo'], boxJumps:['plyo'],
  singleLegPogo:['plyo'], skaterHops:['plyo'], bounding:['plyo'], broadJump:['plyo'], aSkip:['plyo'], jumpRope:['plyo'],
  plank:['core'], deadBug:['core'], birdDog:['core'], hangingKneeRaise:['core'], suitcaseCarry:['core'], farmerCarry:['core'],
  pullUps:['pull'], invertedRow:['pull'], singleArmRow:['pull'], straightArmPulldown:['pull'],
  benchPress:['push'], pushUps:['push'], shoulderPress:['push'], curls:['arms'], triceps:['arms'], lateralRaise:['arms'],
};
const ROLE_LABEL = {quad:'a squat-type lift (quads)', single:'single-leg work', hinge:'a hinge or glute lift (hamstrings, glutes)', hip:'side-of-hip work (knee control)', calf:'calves', plyo:'jumps', core:'core', pull:'a pull (back)', push:'a press (chest, shoulders)', arms:'arm work'};
const ROLE_WORDS = {quad:'quads legs squat thigh knee', single:'single leg unilateral lunge', hinge:'hamstrings glutes hinge posterior butt', hip:'hips glutes hip abductor knee', calf:'calves calf achilles ankle', plyo:'jumps plyometric power', core:'core abs trunk', pull:'back pull lats row', push:'chest shoulders press push', arms:'arms biceps triceps shoulders'};
const FOCUS_NEEDS = {lower:['quad','hinge','single','hip','calf','core'], upper:['pull','push','core'], full:['quad','hinge','pull','push','core','single']};
// Every exercise version the equipment allows, for the search box.
function exerciseCatalog(avail){
  avail = avail || equipmentSet(); const out = [], seen = new Set();
  ALL_SLOTS().forEach(slot=>{ const def = exerciseDef(slot); (def.variants||[]).forEach((v,vi)=>{
    if(!v.needs.every(id=>avail.has(id))) return;
    const key = v.name+'|'+v.equip; if(seen.has(key)) return; seen.add(key);
    const roles = EXERCISE_ROLES[slot] || [];
    out.push({slot, vi, name:v.name, equip:v.equip, roles, words:(v.name+' '+v.equip+' '+roles.map(r=>ROLE_WORDS[r]||'').join(' ')).toLowerCase()});
  }); });
  return out;
}
// Search: every word must appear in the name, equipment or body area; name matches first.
function searchExercises(q, avail, limit){
  const words = String(q||'').toLowerCase().split(/\s+/).filter(Boolean); if(!words.length) return [];
  return exerciseCatalog(avail).filter(e=>words.every(w=>e.words.includes(w)))
    .sort((a,b)=>(words.every(w=>b.name.toLowerCase().includes(w)) - words.every(w=>a.name.toLowerCase().includes(w))) || a.name.localeCompare(b.name))
    .slice(0, limit||12);
}
// A line for one version of an exercise; amount (reps or seconds) given or suggested.
function lineForVariant(slot, vi, sets, amount, avail){
  const def = exerciseDef(slot); const v = def && def.variants[vi]; if(!v) return null;
  const r = {name:v.name, equip:v.equip, unit:v.unit||def.unit, per:('per' in v) ? v.per : def.per, how:('how' in v) ? v.how : def.how, id:slot, bodyweight: v.needs.length===0 || /bodyweight/i.test(v.equip)};
  const base = lineForExercise(slot, sets, new Set([...v.needs]), r);
  if(!base) return null;
  if(amount>0 && !isCarry(r)){
    const m = base.line.match(SWAP_LINE_RE); const unitS = r.unit==='hold' ? 's' : '';
    const suf = (m[2].match(/(\/(?:leg|arm))$/)||[])[1] || '';
    return {...base, line: base.line.replace(/^(\d+)×\S+/, `${sets}×${Math.round(amount)}${unitS}${suf}`)};
  }
  return base;
}
// Is the workout well rounded for its focus? Returns what is covered, what is missing (with
// exercises to add), and doubled-up areas (with a swap toward what is missing).
function workoutReview(items, focus, avail){
  avail = avail || equipmentSet();
  const roleCount = {}; items.forEach(it=>(EXERCISE_ROLES[it.slot]||[]).forEach(r=>{ roleCount[r] = (roleCount[r]||0)+1; }));
  const lowerN = ['quad','single','hinge','hip','calf','plyo'].reduce((a,r)=>a+(roleCount[r]||0),0);
  const upperN = ['pull','push','arms'].reduce((a,r)=>a+(roleCount[r]||0),0);
  const detected = !items.length ? null : upperN===0 ? 'lower' : lowerN===0 ? 'upper' : 'full';
  focus = focus || detected || 'full';
  const have = new Set(items.map(it=>it.name));
  const cat = exerciseCatalog(avail);
  const optionsFor = role => { const seenSlot = new Set(); return cat.filter(e=>e.roles[0]===role && !have.has(e.name) && !seenSlot.has(e.slot) && seenSlot.add(e.slot)).slice(0,3); };
  const needs = FOCUS_NEEDS[focus];
  const missing = needs.filter(r=>!roleCount[r]).map(r=>({role:r, label:ROLE_LABEL[r], options:optionsFor(r)})).filter(x=>x.options.length);
  const doubled = Object.keys(roleCount).filter(r=>roleCount[r]>=2 && ['calf','arms','plyo','core'].includes(r) && missing.length)
    .map(r=>({role:r, label:ROLE_LABEL[r], count:roleCount[r], swapTo:missing[0]}));
  const notes = [];
  if((roleCount.push||0) > (roleCount.pull||0)+1) notes.push('More pressing than pulling: runners usually want at least as much pulling, for posture.');
  // Optional (defect 204): worth suggesting, but a workout without it is still well rounded.
  // Jumps: valuable for runners, but not for everyone (an irritated knee, for one).
  const optional = (focus==='lower' || focus==='full') && !roleCount.plyo ? [{role:'plyo', label:'a jump, for the spring runners use on every stride', options: optionsFor('plyo')}].filter(x=>x.options.length) : [];
  // Too much of one kind (defect 204): past two of a kind, more adds fatigue faster than benefit.
  // Each names the last one of that kind, to drop or swap.
  const tooMuch = [];
  const lastOf = test => { for(let k=items.length-1; k>=0; k--) if(test(items[k])) return k; return -1; };
  const cnt = test => items.filter(test).length;
  const groups = [
    {test: it=>orderGroup(it)===2, what:'heavy two-leg lifts', why:'a third adds fatigue more than strength'},
    {test: it=>(EXERCISE_ROLES[it.slot]||[])[0]==='hinge', what:'hinge or glute lifts', why:'the hamstrings and lower back tire quickly'},
    {test: it=>(EXERCISE_ROLES[it.slot]||[]).includes('single') && orderGroup(it)!==2, what:'single-leg exercises', why:'they tire the same muscles each time'},
    {test: it=>(EXERCISE_ROLES[it.slot]||[])[0]==='plyo', what:'jumps', why:'power work suffers once you are tired, so one or two is enough'},
    {test: it=>(EXERCISE_ROLES[it.slot]||[])[0]==='calf', what:'calf exercises', why:'two cover them'},
    {test: it=>(EXERCISE_ROLES[it.slot]||[])[0]==='arms', what:'arm exercises', why:'two cover them'},
    {test: it=>(EXERCISE_ROLES[it.slot]||[])[0]==='core', what:'core exercises', why:'two cover them'},
  ];
  groups.forEach(gp=>{ const n = cnt(gp.test); if(n>2) tooMuch.push({count:n, what:gp.what, why:gp.why, index:lastOf(gp.test)}); });
  return {focus, detected, covered: needs.filter(r=>roleCount[r]), missing, doubled, notes, optional, tooMuch};
}
// The order to do a workout in (defect 202). What comes first is done freshest, so: jumps, then
// heavy two-leg lifts, single-leg lifts, the other main lifts (in a full-body workout lower and
// upper alternate, so one half rests while the other works), smaller and isolation work, and
// core last, since a tired trunk makes heavy lifts less stable. Stable within each group.
const ISOLATION_SLOTS = new Set(['hamstringCurl','legExtension','cableKickback','wallSit','spanishSquat','gluteBridge','curls','triceps','lateralRaise','straightArmPulldown']);
function orderGroup(it){
  const roles = EXERCISE_ROLES[it.slot] || [];
  const body = /bodyweight/i.test(it.equip||'');
  if(roles[0]==='plyo') return 1;
  if(roles[0]==='core') return 6;
  if(ISOLATION_SLOTS.has(it.slot) || ['hip','calf','arms'].includes(roles[0])) return 5;
  if(roles.includes('single')) return 3;
  if(roles[0]==='quad' || roles[0]==='hinge') return body ? 3 : 2;
  return 4; // pulls and presses
}
function suggestedOrder(items){
  const idx = items.map((it,i)=>({it, i, g: orderGroup(it)}));
  const by = g => idx.filter(x=>x.g===g);
  const lowerMain = [...by(2), ...by(3)], upperMain = by(4);
  let middle = [];
  if(lowerMain.length && upperMain.length){ // full body: alternate, lower first
    for(let k=0; k<Math.max(lowerMain.length, upperMain.length); k++){ if(lowerMain[k]) middle.push(lowerMain[k]); if(upperMain[k]) middle.push(upperMain[k]); }
  } else middle = [...lowerMain, ...upperMain];
  return [...by(1), ...middle, ...by(5), ...by(6)].map(x=>x.i);
}
// The exercises on the last day of a week, for the next week's first session to avoid.
function strengthNamesBefore(prevWeek){
  const last = prevWeek && prevWeek.days && prevWeek.days[prevWeek.days.length-1];
  return (last && last.strengthExercises || []).map(l=>{ const m = String(l).match(SWAP_LINE_RE); return m ? swapBaseName(m[3]) : null; }).filter(Boolean);
}
function refreshStrengthWorkouts(days, phase, weekIndex, opts){
  opts = opts||{};
  const avail = equipmentSet(opts.equipment);
  // Each focus counts its own sessions, so one lower session a week still walks every lift
  // in its pools (a shared count gave it only even numbers, and an even-length pool lost
  // half its lifts); and each session avoids what the sessions either side of it hold.
  // opts.strengthPhase: the phase the lifting follows when it differs from the running (a
  // recovery plan's later weeks lift at peak-week "maintain" level, defect 183)
  const liftPhase = opts.strengthPhase || phase;
  const tierOf = d => lowerStrengthTierForPhase(liftPhase, d.daysToRace!=null ? d.daysToRace : opts.minDaysToRace, opts.strengthCutoffDays);
  const focusOf = d => (d.strengthFocus==='upper' || tierOf(d)==null) ? 'upper' : 'lower';
  const sDays = days.filter(d=>d.strength);
  const nFocus = {upper: sDays.filter(d=>focusOf(d)==='upper').length, lower: sDays.filter(d=>focusOf(d)==='lower').length};
  const rankOf = d => sDays.filter(x=>focusOf(x)===focusOf(d)).indexOf(d);
  const namesOf = d => (d && d.strengthExercises || []).map(l=>{ const m = String(l).match(SWAP_LINE_RE); return m ? swapBaseName(m[3]) : null; }).filter(Boolean);
  const builtNames = new Set(opts.prevNames || []); // the day before this week, when it held a session
  days.forEach(d=>{
    // Days before opts.fromDate are history: left exactly as they were, but still counted
    // for the rotation and the neighbour check (defect 174).
    // keepDates: a day already under way (today, once a session is started); rebuildDates: a
    // day the runner just changed, rebuilt even if it is in the past.
    const asked = opts.rebuildDates && opts.rebuildDates.has(d.date);
    if(!asked && (d.strengthCustom || (opts.fromDate && d.date < opts.fromDate) || (opts.keepDates && opts.keepDates.has(d.date)))){ namesOf(d).forEach(n=>builtNames.add(n)); return; }
    if(d.type==='rest') Object.assign(d, buildWorkoutMeta(d)); // rest-day text depends on whether strength landed there
    if(!d.strength){ d.strengthTier=undefined; d.strengthExercises=undefined; d.strengthTimeMin=undefined; d.strengthExpress=false; d.strengthAfterRun=false; d.strengthShort=false; d.strengthShortable=false; d.strengthLong=false; d.strengthLongable=false; d.strengthHowTo=undefined; d.strengthLoadNote=undefined; d.strengthOptional=undefined; return; }
    const tier = lowerStrengthTierForPhase(liftPhase, d.daysToRace!=null ? d.daysToRace : opts.minDaysToRace, opts.strengthCutoffDays);
    const variant = weekIndex*Math.max(1, nFocus[focusOf(d)]) + Math.max(0, rankOf(d));
    const avoid = new Set(builtNames);
    _used.length = 0;
    if(d.strengthFocus==='upper' || tier==null){
      d.strengthFocus = 'upper';
      const longable = tier!=null && tier!=='light';
      const long = longable && !!(opts.longDates && opts.longDates.has(d.date));
      d.strengthLong = long; d.strengthLongable = longable; d.strengthShort = false; d.strengthShortable = false;
      d.strengthExercises = buildUpperStrengthWorkout(variant, avail, long, avoid); d.strengthTimeMin = long ? STRENGTH_TIME_MIN.upperFull : STRENGTH_TIME_MIN.upper;
      d.strengthTier = tier || 'light'; // build weeks progress the load; peak and taper hold it
      d.strengthLoadNote = STRENGTH_LOAD_NOTE.upper;
      const usedSoFar = _used.length; d.strengthOptional = buildUpperOptional(variant, avail); _used.length = usedSoFar; // extras need no how-to
    } else {
      const express = !!d.strengthExpress && tier!=='light';
      // Full or Shorter is a choice only in build weeks (heavy tier). The peak-week maintain
      // session is already the short one (same five lifts at about 28 min), so a second
      // option there saved nothing and its chip claimed 40 min (defect 150).
      const short = !express && tier==='heavy' && opts.shortDates && opts.shortDates.has(d.date);
      const useTier = express ? 'express' : short ? 'short' : tier;
      d.strengthShort = !!short; d.strengthShortable = tier==='heavy' && !express; d.strengthLong = false; d.strengthLongable = false;
      d.strengthExercises = buildLowerStrengthWorkout(useTier, variant, opts.weekInBlock, avail, avoid); d.strengthTimeMin = express ? STRENGTH_TIME_MIN.express : short ? STRENGTH_TIME_MIN.short : STRENGTH_TIME_MIN[tier];
      d.strengthTier = useTier;
      d.strengthLoadNote = (_used.filter(x=>!x.bodyweight).length===0) ? STRENGTH_LOAD_NOTE.bodyweight : (STRENGTH_LOAD_NOTE[useTier] || STRENGTH_LOAD_NOTE.heavy);
      const usedSoFar = _used.length; d.strengthOptional = useTier==='heavy' ? buildLowerOptional(avail) : undefined; _used.length = usedSoFar;
    }
    // One how-to per unfamiliar exercise in this session, in the order they appear.
    const seen = new Set(); d.strengthHowTo = [];
    _used.forEach(ex=>{ if(ex.how && !seen.has(ex.name)){ seen.add(ex.name); d.strengthHowTo.push({name:ex.name, how:ex.how}); } });
    _used.length = 0;
    namesOf(d).forEach(n=>builtNames.add(n));
  });
}

/* ============================= scheduling ============================= */
// Quality days sit opposite the long run: one session three days away; two sessions two
// and four days away (long Sun -> Tue/Thu), so every hard day has >= 48 h on both sides.
function qualityDowsFor(longDow, nQuality){
  if(nQuality>=2) return [(longDow+2)%7, (longDow+4)%7];
  return [(longDow+3)%7];
}
// Kept for the onboarding/setup contract (speedDow/strengthDows). Strength placement is now
// re-scored every week, so strengthDows only acts as a tie-breaker.
function deriveScheduleFromLongDow(longDow, strengthPerWeek){
  const speedDow = (longDow+3)%7;
  const strengthDows = [(longDow+1)%7, (speedDow+1)%7].slice(0, strengthPerWeek==null?2:Math.max(1,strengthPerWeek));
  return { speedDow, strengthDows };
}
function evenlySpacedPositions(n, k){
  if(k<=0 || n<=0) return [];
  const positions = [];
  for(let i=0;i<k;i++) positions.push(Math.floor((i*n)/k + n/(2*k)));
  return positions;
}
// User-facing spacing warnings (edit/swap previews). Upper-body work before a hard day is
// fine, so only lower-body strength is flagged there.
function scheduleWarnings(week){
  const warnings = [];
  const DOW = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  const longDay = week.days.find(d=>d.type==='long');
  const qualityDays = week.days.filter(d=>QUALITY_TYPES.includes(d.type) && d.type!=='long' && !d.easyVariety);
  const hardDays = longDay ? [longDay, ...qualityDays] : qualityDays;
  if(longDay) qualityDays.forEach(q=>{ if(circularDayDist(q.dow, longDay.dow)<2) warnings.push(`${q.label} (${DOW[q.dow]}) is only a day from your Long Run (${DOW[longDay.dow]}) — most coaches recommend 48+ hours between hard efforts.`); });
  for(let i=0;i<qualityDays.length;i++) for(let j=i+1;j<qualityDays.length;j++){ if(circularDayDist(qualityDays[i].dow, qualityDays[j].dow)<2) warnings.push(`${qualityDays[i].label} and ${qualityDays[j].label} are back-to-back — most coaches recommend 48+ hours between hard efforts.`); }
  week.days.filter(d=>d.strength && d.strengthFocus!=='upper').forEach(s=>{
    hardDays.forEach(h=>{
      if(h.id===s.id && h.type==='long') warnings.push(`Heavy strength on top of the Long Run (${DOW[h.dow]}) — move it to the day after, or keep it to upper body/core.`);
      else if(((h.dow-1+7)%7)===s.dow && !(h.type==='long' && !((h.racePaceKm||0)>0.5))) warnings.push(`Lower-body strength on ${DOW[s.dow]} falls the day before ${h.label} (${DOW[h.dow]}) — heavy legs the day before a key run blunts the run; swap it to upper body/core or another day.`);
    });
  });
  return warnings;
}

/* ============================= periodization tables ============================= */
function raceClass(raceKm){ return raceKm>=40 ? 'marathon' : raceKm>=21 ? 'half' : raceKm>=15 ? 'mid' : raceKm>=10 ? '10k' : '5k'; }
// Days before race the taper begins (Bosquet: most of the benefit arrives in 8-14 days;
// marathons take the long end because the final long run needs 3 weeks to absorb).
function taperDaysFor(raceKm){ return raceKm>=40 ? 21 : raceKm>=21 ? 14 : raceKm>=15 ? 10 : 7; }
// How much of peak volume to run in the week whose mid-point is d days from the race.
function taperVolumeFactor(raceKm, d){
  const cls = raceClass(raceKm);
  if(cls==='marathon') return interp([[0,0.45],[6,0.55],[13,0.70],[20,0.85],[27,1]], d);
  if(cls==='half') return interp([[0,0.50],[6,0.60],[13,0.80],[20,1]], d);
  if(cls==='mid') return interp([[0,0.55],[6,0.65],[13,0.9],[16,1]], d);
  return interp([[0,0.55],[6,0.70],[13,1]], d);
}
// Long run share of peak when the long run itself falls d days before the race.
function taperLongFactor(raceKm, d){
  const cls = raceClass(raceKm);
  if(cls==='marathon') return interp([[0,0],[4,0.3],[7,0.4],[14,0.6],[21,0.8],[28,1]], d);
  if(cls==='half') return interp([[0,0],[4,0.4],[7,0.55],[14,0.8],[21,1]], d);
  return interp([[0,0],[4,0.5],[7,0.65],[14,1]], d);
}
// Peak weekly volume.
// 5K/10K: Daniels - racing short needs no extra mileage; train at the volume you already run
// (the owner's choice to trim ~10% for runners far above what the race needs is kept, and
// labelled as such). 15K to half: Pfitzinger, Faster Road Racing, plan tiers (up to 40 mi,
// 40-55, 55-70), peaking at the top of the runner's tier. Marathon: Pfitzinger, Advanced
// Marathoning, tiers (up to 55 mi, 55-70, 70-85). A runner above the top tier holds. The
// Daniels step rule below decides how fast the peak can actually be reached.
const PFITZ_TIERS_MI = { half:[40,55,70], marathon:[55,70,85] };
function targetPeakWeeklyKm(raceKm, currentKm, longEmphasis, nTrainWeeks){
  const cls = raceClass(raceKm);
  const curMi = kmToUnit(currentKm, 'mi');
  if(cls==='5k' || cls==='10k'){
    // Owner decision: well above what a short race needs -> ease down ~10%.
    const plentyKm = {'5k':55,'10k':65}[cls];
    if(currentKm > plentyKm) return Math.max(plentyKm, currentKm*0.9);
    return Math.min(plentyKm, currentKm*1.25); // build about a quarter above the start; the step rule decides how far the weeks allow
  }
  const tiers = PFITZ_TIERS_MI[cls==='marathon' ? 'marathon' : 'half'];
  const top = tiers.find(t=>curMi<=t);
  if(top==null) return currentKm; // above the top tier: hold
  let peakMi = top;
  // Long-run emphasis nudges within the tier rather than changing it.
  if(longEmphasis==='low') peakMi = Math.max(curMi, top-5);
  if(longEmphasis==='high' && top<tiers[tiers.length-1]) peakMi = top+5;
  return Math.max(currentKm, unitToKm(peakMi, 'mi'));
}
function peakLongTargetKm(raceKm, peakWeeklyKm, longEmphasis, runsPerWeek){
  const cls = raceClass(raceKm);
  const emph = longEmphasis==='high' ? 1.12 : longEmphasis==='low' ? 0.88 : 1;
  // Fewer run days -> each run is a bigger share, including the long one (Daniels' 25-30%
  // assumes 5-7 runs; a 4-day runner's long run sits nearer a third of the week).
  // Daniels' share (30% under 40 mi/wk, 25% above); Pfitzinger's long-run distances for the
  // half (up to 16-20 mi) and marathon (20-22 mi) as the ceilings.
  const share = peakWeeklyKm < 64 ? 0.30 : 0.25;
  let t;
  if(cls==='5k' || cls==='10k') t = peakWeeklyKm*share;
  else if(cls==='mid' || cls==='half') t = Math.min(peakWeeklyKm*Math.max(share, 0.30), unitToKm(20,'mi'));
  else t = Math.min(Math.max(unitToKm(20,'mi'), peakWeeklyKm*0.32), unitToKm(22,'mi'));
  return t*emph;
}
// Ceiling on the long run as a share of that week's volume. Recreational marathon plans run
// higher shares than Daniels' 25-30% (Higdon's novice plans sit near 40-45%) - allowed, but
// the week still needs real easy running around it.
function longFracCap(raceKm, weeklyKm, runsPerWeek){
  const cls = raceClass(raceKm);
  // Daniels: the long run is the lesser of 25% of weekly mileage (30% below ~40 mi/week) or
  // 150 min. Marathon exception: Higdon's novice plans run a 20-mile long run on a ~40-mile
  // week (50%), tapering to Daniels' share as volume rises.
  if(cls==='marathon') return interp([[64,0.50],[80,0.40],[100,0.30],[120,0.25]], weeklyKm);
  return weeklyKm < 64 ? 0.30 : 0.25;
}
function longTimeCapMin(raceKm){ return raceKm>=40 ? 195 : 150; }

/* ============================= phase allocation (Daniels) ============================= */
// Daniels, "Setting Up a Season of Training" (and Running Formula, Figure 8.2): a 24-week
// season has four 6-week phases; with fewer weeks, each week of each phase has a priority
// number and you take the lowest numbers first. Verbatim from the figure:
//   Phase I   (foundation / injury prevention): 1, 2, 3, 13, 21, 23
//   Phase II  (initial quality: reps, hills, strides): 10, 11, 12, 18, 19, 20
//   Phase III (transition quality: the hardest, interval phase): 7, 8, 9, 14, 15, 16
//   Phase IV  (final quality: threshold + race-specific): 4, 5, 6, 17, 22, 24
// His examples check out: 6 weeks -> I 3, IV 3; 10 weeks -> I 3, II 1, III 3, IV 3.
// Beyond 24 weeks the extra weeks extend Phase I (foundation), which is the only extension
// the method implies; that part is mine.
const DANIELS_PRIORITY = { I:[1,2,3,13,21,23], II:[10,11,12,18,19,20], III:[7,8,9,14,15,16], IV:[4,5,6,17,22,24] };
// Daniels' priority table: with n weeks, the n highest-priority weeks are trained. A runner
// who skips base already has it, so the same priorities are walked with Phase I removed:
// the freed weeks go to race-specific (IV) and interval (III) work before reps (II).
function danielsPhaseWeeks(totalWeeks, skipBase){
  const n = Math.max(1, Math.round(totalWeeks));
  const order = []; for(let p=1;p<=24;p++){ Object.keys(DANIELS_PRIORITY).forEach(ph=>{ if(DANIELS_PRIORITY[ph].includes(p)) order.push(ph); }); }
  const usable = skipBase ? order.filter(ph=>ph!=='I') : order;
  const counts = {I:0, II:0, III:0, IV:0};
  usable.slice(0, Math.min(n, usable.length)).forEach(ph=>{ counts[ph]++; });
  if(n>usable.length) counts[skipBase ? 'IV' : 'I'] += n-usable.length;
  return counts;
}

/* ============================= session sizing ============================= */
// Minutes of hard running by type, phase and position in the phase (0..1), for the primary
// quality day. Secondary sessions run at ~65%. These are the time budgets; the percentage
// caps in sizeQuality() then trim them for low-volume weeks.
function qualityMinutes(type, cls, phase, t){
  const short = cls==='5k' || cls==='10k';
  switch(type){
    case 'tempo': return short ? interp([[0,20],[1,25]], t) : interp([[0,20],[1,phase==='peak'?40:32]], t);
    case 'cruise': return short ? interp([[0,20],[1,28]], t) : interp([[0,24],[1,36]], t);
    case 'intervals': return short ? interp([[0,14],[1,20]], t) : interp([[0,12],[1,18]], t);
    case 'reps': return interp([[0,8],[1,12]], t); // minutes at R pace, excluding recovery
    case 'hills': return interp([[0,9],[1,13]], t);  // 6-10 reps of 60-90s
    case 'overunder': return interp([[0,15],[1,18]], t);
    case 'racepace': return cls==='marathon' ? interp([[0,40],[1,55]], t) : cls==='half' ? interp([[0,25],[1,40]], t) : interp([[0,20],[1,30]], t);
    case 'progression': return 0; // sized as a whole run
    case 'fartlek': return 0;
    default: return 20;
  }
}
// Minimum worthwhile session, in minutes at the session's pace. Daniels' 20 min at T and
// ~12 min at I assume a runner at 40+ km/week; below that the floor scales down so a
// 20 km week isn't a tempo day plus scraps.
function floorMinutesFor(type, weeklyKm){
  const T = interp([[15,10],[25,14],[40,20]], weeklyKm);
  if(type==='tempo'||type==='cruise'||type==='overunder') return T;
  if(type==='intervals') return interp([[15,6],[25,9],[40,12]], weeklyKm);
  if(type==='racepace') return interp([[20,10],[40,15]], weeklyKm);
  return 0;
}
// Daniels' shares of weekly volume: T <= 10%, I <= 8% (and <= 10 km), R <= 5%.
function qualityShareCap(type){
  return type==='intervals' ? 0.08 : type==='reps' ? 0.05 : type==='hills' ? 0.08 : type==='racepace' ? 0.16 : 0.10;
}
function paceKeyForType(type){
  return type==='intervals' ? 'intervalPerKm' : type==='reps' ? 'repPerKm' : type==='racepace' ? 'racePerKm' : type==='hills' ? 'intervalPerKm' : 'tempoPerKm';
}
// Returns {qualityKm, warmupKm, cooldownKm, km} for a structured session, obeying: the time
// budget, the share cap, "quality shorter than the race" for 10K+, and the whole day
// shorter than the week's long run.
function sizeQuality(type, cls, phase, t, scale, weeklyKm, longKm, raceKm, paces){
  if(type==='progression' || type==='fartlek'){
    // a whole run, not a block: never scaled into a token jog
    const km = clamp(Math.min(weeklyKm*0.16, longKm*0.8), kmForMinutes(30, paces.easyPerKm), 14); // Daniels: a run is at least 30 min
    return {qualityKm:0, warmupKm:0, cooldownKm:0, km:round1(km)};
  }
  const pace = paces[paceKeyForType(type)] || paces.tempoPerKm;
  let qKm = kmForMinutes(qualityMinutes(type, cls, phase, t)*scale, pace);
  qKm = Math.min(qKm, weeklyKm*qualityShareCap(type));
  if(type==='intervals') qKm = Math.min(qKm, 10);
  if(raceKm>=10 && type!=='racepace') qKm = Math.min(qKm, raceKm*0.85);
  if(type==='racepace' && cls!=='marathon') qKm = Math.min(qKm, raceKm*0.6);
  // The share caps are ceilings, not targets: below a certain size a session stops being a
  // stimulus. Floors: ~20 min at threshold (3 x 1 mile), ~12 min at I pace, 6 x 200 m reps,
  // 6 hill reps. Scaled sessions (taper, secondary) keep ~70% of the floor.
  const floorKm = type==='reps' ? (weeklyKm<30 ? 1.0 : 1.2) : type==='hills' ? (weeklyKm<30 ? 1.2 : 1.8) : kmForMinutes(floorMinutesFor(type, weeklyKm), pace);
  const floorMul = scale <= 0.65 ? 0.7 : scale < 0.85 ? 0.85 : 1;
  const floorEff = Math.min(floorKm*floorMul, Math.max(weeklyKm*qualityShareCap(type), kmForMinutes(20, pace)));
  qKm = Math.max(qKm, floorEff);
  if(type==='tempo') qKm = Math.min(qKm, kmForMinutes(40, pace)); // Daniels: 20-40 min continuous
  let warmupKm = QUALITY_WARMUP_KM, cooldownKm = QUALITY_COOLDOWN_KM;
  // The structured block = hard work + recovery jogs; the whole session (warm-up + block +
  // cool-down) stays shorter than the long run - a quality day is never the week's biggest.
  const ratio = BLOCK_RATIO[type]||1;
  const maxDay = Math.max(7, longKm*0.9);
  let block = qKm*ratio;
  const floorBlock = floorEff*ratio;
  for(let i=0;i<4;i++){
    if(block + warmupKm + cooldownKm <= maxDay) break;
    if(warmupKm>1.5){ warmupKm = 1.5; cooldownKm = 1.0; continue; }
    block = Math.max(floorBlock, maxDay - warmupKm - cooldownKm);
  }
  let eff = structuredEffort(type, block, raceKm);
  const floorTarget = floorEff*(type==='tempo' ? 0.98 : 0.92);
  for(const k of [1.1, 1.2, 1.3, 1.45, 1.6]){
    if(eff.workKm >= floorTarget) break;
    const tryBlock = block*k;
    if(tryBlock + warmupKm + cooldownKm > maxDay){
      if(warmupKm>1.5){ warmupKm = 1.5; cooldownKm = 1.0; }
      if(tryBlock + warmupKm + cooldownKm > maxDay && tryBlock > floorBlock*1.35) break;
    }
    const e2 = structuredEffort(type, tryBlock, raceKm);
    if(e2.workKm > eff.workKm){ eff = e2; block = tryBlock; }
  }
  block = Math.min(block, eff.structuredKm);
  const workKm = round1(Math.min(eff.workKm, block));
  return {qualityKm:workKm, warmupKm:round1(warmupKm), cooldownKm:round1(cooldownKm), km:round1(block+warmupKm+cooldownKm), blockKm:round1(block)};
}

/* ============================= session rotations ============================= */
// Daniels/Pfitzinger-style progression: build = threshold + hills + economy work; peak =
// race-specific (short races: VO2max intervals and reps around threshold; long races:
// extended threshold, race-pace rehearsal, over/unders, occasional intervals).
// Daniels: Phase II = R-pace reps and hills (economy and speed, light on total stress);
// Phase III = I-pace intervals with some T (the hardest phase); Phase IV = threshold work
// and race-specific sessions. Hilly courses swap more hill sessions in.
const ROTATIONS = {
  II:  { short:['hills','reps','hills','reps'], long:['hills','reps','hills','tempo'] },
  III: { short:['intervals','tempo','intervals','cruise'], long:['intervals','cruise','intervals','tempo'] },
  IV:  { short:['racepace','tempo','intervals','cruise'], long:['tempo','racepace','cruise','overunder','racepace','tempo'] },
  IIHilly:  { short:['hills','reps','hills','reps'], long:['hills','tempo','hills','cruise'] },
  IIIHilly: { short:['intervals','hills','intervals','cruise'], long:['intervals','hills','cruise','tempo'] },
  IVHilly:  { short:['racepace','tempo','intervals','cruise'], long:['tempo','racepace','hills','cruise','racepace','overunder'] },
  secondaryII: { short:['hills','fartlek','hills','progression'], long:['fartlek','hills','progression','hills'] },
  secondary: { short:['cruise','fartlek','cruise','progression'], long:['fartlek','progression','cruise','fartlek'] },
};
function rotationFor(danielsPhase, cls, isHilly, secondary){
  const key = secondary ? ((danielsPhase==='I' || danielsPhase==='II') ? 'secondaryII' : 'secondary') : ((danielsPhase==='I' ? 'II' : danielsPhase) + (isHilly ? 'Hilly' : ''));
  return ROTATIONS[key][cls==='5k'||cls==='10k' ? 'short' : 'long'];
}

/* ============================= week builder ============================= */
// spec: {weekStart, weeklyKm, longKm, longDow, phase, isCutback, weekIndex, weekInBlock,
//        quality:[{dow,type,km,warmupKm,cooldownKm,qualityKm}], runsPerWeek, strides:0..2,
//        strengthDows, strengthPerWeek, raceKm, raceDate(optional), paces, varietyType,
//        medLong:bool, longRacePaceKm, isHilly}
function buildWeekDays(spec){
  const days = [];
  for(let d=0; d<7; d++){
    const date = addDays(spec.weekStart, d);
    const daysToRace = spec.raceDate ? daysBetween(date, spec.raceDate) : null;
    days.push({id:uid(), date:fmtDate(date), dow:date.getDay(), type:'rest', km:0, strength:false, label:'Rest', notesOverride:null, treadmillHills:false, warmupKm:0, cooldownKm:0, daysToRace});
  }
  const longIdx = days.findIndex(x=>x.dow===spec.longDow);
  let remaining = Math.max(0, spec.weeklyKm - spec.longKm);
  const qualityIdxs = [];
  (spec.quality||[]).forEach(q=>{
    const idx = days.findIndex((x,i)=>x.dow===q.dow && x.type==='rest' && i!==longIdx);
    if(idx===-1) return;
    days[idx] = {...days[idx], type:q.type, km:q.km, label:TYPE_LABELS[q.type], warmupKm:q.warmupKm||0, cooldownKm:q.cooldownKm||0, qualityKm:q.qualityKm||0, secondary:!!q.secondary};
    qualityIdxs.push(idx);
    remaining = Math.max(0, remaining - q.km);
  });
  const usedRunDays = (spec.longKm>0?1:0) + qualityIdxs.length;
  const easyDaysNeeded = Math.max(0, spec.runsPerWeek - usedRunDays);
  const forced = new Set(spec._forceRest||[]);
  const candidateIdxs = days.map((x,i)=>i).filter(i=>i!==longIdx && !qualityIdxs.includes(i) && !forced.has(days[i].dow));
  // Easy days go where they space the week best: each pick maximises the gap to the runs
  // already placed (long + quality + earlier picks), so three run days never bunch together
  // while rest days sit unused. Ties go to the day after the long run (the recovery slot)
  // once the week has four or more runs.
  const runIdxs = [longIdx, ...qualityIdxs].filter(i=>i>=0);
  const easyIdxs = [];
  for(let k=0; k<easyDaysNeeded; k++){
    let best=null, bestScore=-Infinity;
    candidateIdxs.forEach(i=>{
      if(easyIdxs.includes(i)) return;
      const placed = runIdxs.concat(easyIdxs);
      const gap = placed.length ? Math.min(...placed.map(j=>circularDayDist(days[i].dow, days[j].dow))) : 7;
      const afterLong = longIdx>=0 && days[i].dow===(spec.longDow+1)%7;
      const nextIsHard = runIdxs.some(j=>days[j].dow===(days[i].dow+1)%7);
      const score = gap*10 + (afterLong && spec.runsPerWeek>=4 ? 3 : 0) + (nextIsHard ? 0 : 1) - i*0.01;
      if(score>bestScore){ bestScore=score; best=i; }
    });
    if(best==null) break;
    easyIdxs.push(best);
  }
  easyIdxs.sort((a,b)=>a-b);

  const recoveryIdx = easyIdxs.length>=2 ? easyIdxs.find(i=>days[i].dow===(spec.longDow+1)%7) : undefined;
  let aerobicIdx = null;
  if(spec.medLong && easyIdxs.length>=2){
    const cands = easyIdxs.filter(i=>i!==recoveryIdx);
    aerobicIdx = cands.reduce((best,i)=> circularDayDist(days[i].dow,spec.longDow) > circularDayDist(days[best].dow,spec.longDow) ? i : best, cands[0]);
  }
  const thinPool = easyIdxs.length>0 && remaining/easyIdxs.length < kmForMinutes(45, (spec.paces && spec.paces.easyPerKm) || 360);
  const weight = i => (thinPool || spec._flatEasy) ? 1 : i===recoveryIdx ? 0.6 : i===aerobicIdx ? 1.45 : 1.0;
  const totalW = easyIdxs.reduce((s,i)=>s+weight(i),0);
  // Strides are funded from the easy pool first so the week total stays honest.
  const stridesEligible = easyIdxs.filter(i=>i!==recoveryIdx);
  const stridesIdxs = [];
  if(aerobicIdx!=null && spec.strides>0) stridesIdxs.push(aerobicIdx);
  stridesEligible.forEach(i=>{ if(stridesIdxs.length<(spec.strides||0) && !stridesIdxs.includes(i)) stridesIdxs.push(i); });
  const stridesKmFor = i => (i===aerobicIdx && spec.isHilly) ? HILL_STRIDES_EXTRA_KM : STRIDES_EXTRA_KM;
  // Daniels: easy runs 30-60 min. Pfitzinger (Advanced Marathoning): medium-long runs are
  // 11-16 miles and always shorter than the week's long run.
  const easyPace = (spec.paces && spec.paces.easyPerKm) || 360;
  // Daniels: 30-60 min for most runners; Pfitzinger's general-aerobic runs reach 8-10 mi
  // (~75-90 min) in his 55+ mi/week plans, so the ceiling rises with weekly volume.
  const easyMaxMin = interp([[64,60],[97,90]], Math.max(spec.levelKm||0, spec.weeklyKm||0));
  const easyMaxKm = kmForMinutes(easyMaxMin, easyPace), medMaxKm = Math.min(unitToKm(16,'mi'), (spec.longKm||Infinity)*0.9);
  let capScale = 1;
  let recoveryCap = easyIdxs.length>=3; // the day after the long run stays short (Pfitzinger: 4-6 mi) while the week can be placed without it
  const capRef = Math.max(spec.longKm, spec.capRefLongKm||0);
  const capFor = i => Math.min(capRef>0 ? capRef*0.95 : Infinity, i===aerobicIdx ? medMaxKm : (i===recoveryIdx && recoveryCap) ? Math.min(easyMaxKm*capScale, kmForMinutes(45, easyPace)) : easyMaxKm*capScale) - (stridesIdxs.includes(i)?stridesKmFor(i):0);
  remaining = Math.max(0, remaining - stridesIdxs.reduce((s,i)=>s+stridesKmFor(i),0));
  // Distribute with caps; water-fill so capped mileage flows to the other easy days.
  const alloc = {};
  let pool = remaining, open = easyIdxs.slice();
  for(let pass=0; pass<8 && pool>0.05; pass++){
    if(!open.length){ if(recoveryCap){ recoveryCap = false; open = easyIdxs.slice(); } else if(capScale>=1.1) break; else { capScale += 0.1; open = easyIdxs.slice(); } } // release the recovery cap, then one 10% stretch (66 min), before leaving miles unplaced
    if(!open.length) break;
    const w = open.reduce((s,i)=>s+weight(i),0);
    const next = [];
    let used = 0;
    open.forEach(i=>{ const share = pool*weight(i)/w; const cap = capFor(i)-(alloc[i]||0); const give = Math.min(share, cap); alloc[i]=(alloc[i]||0)+give; used+=give; if(give<share-0.01){} else next.push(i); });
    pool -= used; open = next;
  }
  // A token easy day (under ~2 km) helps nobody: turn it into rest and give its distance to
  // the others. (Shakeout/taper days are handled by the race-week pass, not here.)
  // Days above what the plan promised (spec.promisedRuns) need 85% of the usual floor;
  // a promised day is held down to about 19 minutes before it goes (defect 149).
  const aboveThePromise = spec.runsPerWeek > (spec.promisedRuns||0);
  const smallKm = aboveThePromise ? kmForMinutes(spec.minRunMin||30, easyPace)*0.85 : kmForMinutes(Math.min(spec.minRunMin||30, 20), easyPace)*0.95;
  const tooSmall = easyIdxs.filter(i=>(alloc[i]||0) < smallKm);
  if(tooSmall.length && !spec._noShrink){
    const dropIdx = tooSmall.sort((a,b)=>(alloc[a]||0)-(alloc[b]||0))[0];
    if(spec.runsPerWeek<=3) { /* three days is the floor: keep every run, even a short one */ }
    else if(!spec._flatEasy && !thinPool) return buildWeekDays({...spec, _flatEasy:true}); // equal easy days first
    else return buildWeekDays({...spec, _flatEasy:false, runsPerWeek: spec.runsPerWeek-1, _forceRest:(spec._forceRest||[]).concat(days[dropIdx].dow)});
  }
  const unplaced = round1(pool);
  const varietyIdx = (spec.varietyType && easyIdxs.filter(i=>i!==recoveryIdx && i!==aerobicIdx).length) ? easyIdxs.filter(i=>i!==recoveryIdx && i!==aerobicIdx)[0] : null;
  easyIdxs.forEach(i=>{
    const isVariety = i===varietyIdx;
    const otherEasy = easyIdxs.filter(j=>j!==i && j!==aerobicIdx).map(j=>alloc[j]||0);
    const recoveryOk = i===recoveryIdx && (alloc[i]||0) <= Math.min(9.5, kmForMinutes(45, easyPace)) && (!otherEasy.length || (alloc[i]||0) <= Math.min(...otherEasy)*0.9);
    const role = recoveryOk ? 'recovery' : i===aerobicIdx ? 'aerobic' : 'easy';
    days[i] = {...days[i], type: isVariety ? spec.varietyType : 'easy', km: round1((alloc[i]||0) + (stridesIdxs.includes(i)?stridesKmFor(i):0)),
      label: isVariety ? TYPE_LABELS[spec.varietyType] : (role==='recovery' ? 'Recovery Run' : role==='aerobic' ? 'Medium-Long Run' : 'Easy Run'),
      easyRole: role, strides: stridesIdxs.includes(i) && !isVariety, hillStrides: i===aerobicIdx && stridesIdxs.includes(i) && !!spec.isHilly,
      terrain: i===aerobicIdx ? (spec.isHilly?'hilly':'suggested') : null, progressionEasy: isVariety && spec.varietyType==='progression', easyVariety: isVariety};
  });
  if(spec.longKm>0){
    const rp = spec.longRacePaceKm||0;
    days[longIdx] = {...days[longIdx], type:'long', km:round1(spec.longKm), label:'Long Run', terrain: spec.isHilly?'hilly':'suggested', racePaceKm: rp>0.5 ? round1(rp) : 0, racePaceKmLabel: rp>0.5 ? fmtDist(rp, spec.unit||'km', spec.unit==='mi'?1:0) : null};
  }
  return {days, unplacedKm: unplaced};
}
function finishWeekDays(days, raceKm){ days.forEach(day=>{ Object.assign(day, buildWorkoutMeta(day, raceKm)); }); }

/* ============================= race plan ============================= */
function generatePlan(setup, dayOneOverride){
  const warnings = [];
  const raceDate = parseDate(setup.raceDate);
  const weekStart0 = startOfWeek(dayOneOverride || todayDate(), setup.weekStartDow);
  const totalDays = daysBetween(weekStart0, raceDate);
  const totalWeeks = Math.max(1, Math.ceil((totalDays+1)/7));
  const raceKm = setup.raceDistanceKm;
  const cls = raceClass(raceKm);
  const isHilly = setup.hillsMode==='hilly';
  const unit = setup.units||'km';
  const athlete = buildAthlete(setup);
  const currentKm = Math.max(5, athlete.weeklyKm || 10);
  // Daniels: easy runs are 30-60 minutes. Run days follow from that: the week must be able
  // to give every easy day at least 30 minutes at easy pace once the long run and quality
  // sessions have their share. If it can't, use fewer days and say so.
  const requestedRuns = clamp(setup.runsPerWeek || runsPerWeekFor(currentKm), 3, 7);
  const minEasyKm = kmForMinutes(30, athlete.zones.easyPerKm);
  const maxEasyKm = kmForMinutes(60, athlete.zones.easyPerKm);
  const runsPerWeek = clamp(Math.min(requestedRuns, Math.max(3, Math.floor((currentKm*0.85)/minEasyKm))), 3, 7);
  const longDow = setup.longDow ?? 0;
  const longEmphasis = setup.longRunEmphasis||'balanced', speedEmphasis = setup.speedEmphasis||'balanced';

  // --- taper geometry, by days before the race ---
  // taperMode: 'full' (default), 'light' (half the length, half the volume cut), or 'none'
  // (train through - only race day and the day before are protected; strength continues).
  const taperMode = ['full','light','none'].includes(setup.taperMode) ? setup.taperMode : 'full';
  const taperDays = taperMode==='none' ? 0 : taperMode==='light' ? Math.ceil(taperDaysFor(raceKm)/2) : taperDaysFor(raceKm);
  const strengthCutoffDays = taperMode==='none' ? 1 : taperMode==='light' ? 5 : 10;
  const weekMidDaysToRace = w => daysBetween(addDays(weekStart0, w*7+3), raceDate);
  const isTaperWeek = w => taperDays>0 && weekMidDaysToRace(w) <= taperDays;
  let nTrain = 0; while(nTrain<totalWeeks && !isTaperWeek(nTrain)) nTrain++;
  if(nTrain===0 && totalWeeks>1) nTrain = 1; // always at least one training week when there's time
  const nTaper = totalWeeks - nTrain;

  // --- volume ramp (training weeks) ---
  const userCap = setup.maxWeeklyKm>0 ? setup.maxWeeklyKm : Infinity;
  const startVol = Math.max(Math.min(currentKm, userCap), 3*minEasyKm);
  if(startVol > Math.min(currentKm, userCap)+0.05) warnings.push(`${fmtDist(currentKm,unit,0)}/week cannot give three 30-minute runs at your pace, so the plan starts from ${fmtDist(startVol,unit,0)}/week — three 30-minute easy runs, the smallest week worth building on.`);
  let targetPeak = Math.max(Math.min(targetPeakWeeklyKm(raceKm, currentKm, longEmphasis, nTrain), userCap), 3*minEasyKm); // never trims below the three-run floor
  const trimming = targetPeak < startVol-0.5; // short race, runner well above what it needs (owner decision)
  // Daniels: raise weekly mileage by no more than the number of sessions you run per week
  // (in miles), then hold that level for three to four weeks before the next step.
  // Pfitzinger: every fourth week is a recovery week at ~80%. Together: 4-week blocks of
  // three weeks at a level plus one cutback, each block one step above the last, until the
  // peak is reached. The final training week is never a cutback (the taper follows it).
  const cutbackAt = new Set();
  for(let i=3;i<nTrain;i+=4) cutbackAt.add(i);
  if(cutbackAt.has(nTrain-1)){ cutbackAt.delete(nTrain-1); if(nTrain-2>=2) cutbackAt.add(nTrain-2); }
  const stepKm = unitToKm(runsPerWeek, 'mi');
  // Build pace (owner's option): 'standard' is Daniels' step rule above; 'faster' follows
  // the common 10%-a-week guideline between cutbacks. Faster builds carry more injury
  // risk (Nielsen et al. 2014: runners who raised volume by more than ~30% over two weeks
  // were injured more often), which the onboarding hint says.
  const buildPace = setup.buildPace==='faster' ? 'faster' : 'standard';
  const vols = [], cutbacks = [], levels = [];
  let level = startVol; // the level held through the current block
  for(let i=0;i<nTrain;i++){
    const cb = cutbackAt.has(i);
    if(buildPace==='faster'){
      if(i>0 && !cb) level = trimming ? Math.max(targetPeak, level*0.9) : Math.min(targetPeak, level*1.10);
    } else if(i>0 && i%4===0){
      if(trimming) level = Math.max(targetPeak, level - stepKm);
      else level = Math.min(targetPeak, level + stepKm);
    }
    const v = cb ? level*((Math.abs(targetPeak-startVol)<=0.5||trimming)?0.85:0.80) : level;
    vols.push(round1(v)); cutbacks.push(cb); levels.push(round1(level));
  }
  const peakWeeklyKm = vols.length ? Math.max(...vols) : startVol;
  if(targetPeak - peakWeeklyKm > 5 && cls!=='5k' && cls!=='10k'){
    warnings.push(buildPace==='faster'
      ? `${totalWeeks} weeks allows a build to about ${fmtDist(peakWeeklyKm,unit,0)}/week at 10% a week with cutbacks, short of the ${fmtDist(targetPeak,unit,0)}/week a ${raceLabelKm(raceKm)} plan at your mileage peaks at.`
      : `${totalWeeks} weeks allows a build to about ${fmtDist(peakWeeklyKm,unit,0)}/week — the safe rule is to add no more than ${runsPerWeek} miles at a time and hold each level three to four weeks — short of the ${fmtDist(targetPeak,unit,0)}/week a ${raceLabelKm(raceKm)} plan at your mileage peaks at. Nothing is rushed to close the gap. Choosing "Faster" in the build-pace setting trades some injury risk for a higher peak.`);
  }

  // --- phases: Daniels' priority weeks over the whole plan, taper weeks being the tail of
  //     Phase IV. skipBase (owner's option) hands Phase I weeks to Phases II/III. ---
  const dp = danielsPhaseWeeks(totalWeeks, !!setup.skipBase);
  const fitnessRatio = clamp(startVol/Math.max(targetPeak,1), 0, 1);
  if(runsPerWeek < requestedRuns) warnings.push(`${requestedRuns} running days at ${fmtDist(currentKm,unit,0)}/week would make some easy runs shorter than 30 minutes, the minimum worth running, so the plan starts on ${runsPerWeek} days. A day comes back in any week whose mileage can carry it.`);
  if(raceKm>=15 && currentKm < raceKm*1.6) warnings.push(`${fmtDist(currentKm,unit,0)}/week is low for a ${raceLabelKm(raceKm)}. The plan builds what it safely can, but expect to treat this one as a completion goal unless the mileage comes up first.`);
  if(trimming) warnings.push(`You already run more than a ${raceLabelKm(raceKm)} needs, so the plan eases volume down about 10% to ${fmtDist(targetPeak,unit,0)}/week and spends the freed-up recovery on sharper quality sessions.`);
  let baseCount = setup.skipBase ? 0 : Math.min(dp.I, nTrain);
  let phase2Count = dp.II;
  let phase3Count = dp.III;
  // Phase IV covers the taper weeks too; whatever is left of it before the taper is 'peak'.
  let peakCount = Math.max(0, dp.IV - nTaper);
  // Reconcile to the training weeks actually available (rounding and taper geometry).
  let buildCount = phase2Count + phase3Count;
  let total = baseCount + buildCount + peakCount;
  while(total > nTrain){ if(buildCount>0 && buildCount>=peakCount) buildCount--; else if(peakCount>0) peakCount--; else baseCount--; total--; }
  while(total < nTrain){ peakCount++; total++; }
  if(phase2Count + phase3Count > buildCount){ const over = phase2Count + phase3Count - buildCount; phase3Count = Math.max(0, phase3Count - Math.ceil(over/2)); phase2Count = Math.max(0, buildCount - phase3Count); }
  const phaseFor = w => w>=nTrain ? 'taper' : w<baseCount ? 'base' : w<baseCount+buildCount ? 'build' : 'peak';
  // Within 'build', the first weeks are Daniels' Phase II (reps and hills), the rest Phase III
  // (intervals, the hardest block). Exposed on each week as danielsPhase for the UI.
  const danielsPhaseFor = w => w<baseCount ? 'I' : w<baseCount+phase2Count ? 'II' : w<baseCount+buildCount ? 'III' : 'IV';

  // --- long run ramp ---
  const peakLong = Math.min(peakLongTargetKm(raceKm, peakWeeklyKm, longEmphasis, runsPerWeek), setup.maxLongRunKm>0 ? setup.maxLongRunKm : Infinity);
  const longStep = (cls==='marathon' ? 2.0 : cls==='half' ? 1.6 : 1.3) * (longEmphasis==='high' ? 1.15 : longEmphasis==='low' ? 0.9 : 1);
  const startFrac = 0.26 + (runsPerWeek<=3 ? 0.07 : runsPerWeek===4 ? 0.04 : 0);
  const naturalStart = athlete.longestKm!=null ? Math.min(athlete.longestKm, longFracCap(raceKm, startVol, runsPerWeek)*startVol) : startVol*startFrac;
  const startLong = clamp(naturalStart, Math.min(6, startVol*0.3), peakLong);
  const longs = [];
  let lastLong = startLong;
  for(let i=0;i<nTrain;i++){
    const weekVol = vols[i];
    const cap = Math.min(peakLong, longFracCap(raceKm, weekVol, runsPerWeek)*weekVol, kmForMinutes(longTimeCapMin(raceKm), athlete.zones.longPerKm));
    let L;
    if(i===0) L = Math.min(startLong, cap);
    else if(cutbacks[i]) L = Math.min(lastLong*0.78, cap);
    else L = Math.min(lastLong + longStep, cap);
    if(!cutbacks[i]) lastLong = L;
    longs.push(round1(L));
  }
  const achievedPeakLong = longs.length ? Math.max(...longs) : startLong;
  const readyLongKm = cls==='marathon' ? raceKm*0.75 : raceKm;
  if(peakLong - achievedPeakLong > peakLong*0.15 && achievedPeakLong < readyLongKm){
    warnings.push(`There isn't time to build the long run all the way to ${fmtDist(peakLong,unit,0)} safely — it tops out near ${fmtDist(achievedPeakLong,unit,0)}. Treat this race as a strong effort rather than an all-out time goal, or push the date back if you can.`);
  }

  // --- fitness, paces, goal ---
  const startVdot = athlete.vdot;
  const qualityWeeks = buildCount + peakCount;
  const phaseCounts = {base:baseCount, II:phase2Count, III:phase3Count, peak:peakCount, taper:nTaper};
  const endVdot = startVdot + Math.min(3, qualityWeeks/6); // Daniels: ~1 VDOT per 6 weeks of good training
  const prediction = athlete.races.length ? predictRace(athlete, raceKm) : null;
  const goal = assessGoal(prediction, setup.goalTimeSec);
  let racePerKm;
  if(setup.goalTimeSec){
    racePerKm = (goal.status==='beyond' ? goal.cappedSec : setup.goalTimeSec)/raceKm;
    if(goal.status==='beyond') warnings.push(`Your goal of ${secToClock(setup.goalTimeSec)} is well beyond what your recent result supports (about ${secToClock(prediction.lowSec)}–${secToClock(prediction.highSec)}). Race-pace work is set at ${secToClock(goal.cappedSec)} pace instead, so you rehearse something your fitness can hold; a tune-up race partway through can reset this.`);
    else if(goal.status==='ambitious') warnings.push(`Your goal of ${secToClock(setup.goalTimeSec)} is at the optimistic end of what your recent result supports (about ${secToClock(prediction.lowSec)}–${secToClock(prediction.highSec)}). Worth chasing, but expect the race-pace sessions to feel like work.`);
  } else {
    racePerKm = prediction ? prediction.sec/raceKm : predictedPaceSecPerKmFromVdot(endVdot, raceKm);
  }
  if(prediction) prediction.notes.forEach(n=>warnings.push(n));
  const rampWeeks = Math.max(nTrain-1, 1);
  const vdotForWeek = w => { if(w>=nTrain) return endVdot; const q0 = baseCount; if(w<q0) return startVdot; return startVdot + (endVdot-startVdot)*clamp((w-q0+1)/Math.max(qualityWeeks,1), 0, 1); };

  // --- quality configuration ---
  // Daniels' and Pfitzinger's four-day plans run two quality sessions plus the long run, with
  // sessions sized to the week (the share caps do that here) and 48 h between hard days (the
  // day layout does that). So the gate is run days, not mileage: 'high' from four runs,
  // 'balanced' from five, 'low' never (and quality waits for the final phase).
  const introducePhase = 'build'; // 'Less' means one shorter session a week, not a build phase with none
  const sessionScale = speedEmphasis==='high' ? 1.1 : speedEmphasis==='low' ? 0.85 : 1;
  const nQualityFor = runs => speedEmphasis==='low' ? 1 : speedEmphasis==='high' ? (runs>=4 ? 2 : 1) : (runs>=5 ? 2 : 1);
  let mpWeekCount = 0; // eligible race-pace long-run weeks seen so far (every other one carries it)

  const weeks = [];
  for(let w=0; w<totalWeeks; w++){
    const weekStart = addDays(weekStart0, w*7);
    const phase = phaseFor(w);
    const isCutback = w<nTrain && cutbacks[w];
    const weekInBlock = w<nTrain ? (w%4) : 0;
    const weekVdot = vdotForWeek(w);
    const paces = zonesForVdot(athlete, weekVdot); paces.racePerKm = racePerKm;
    const midD = weekMidDaysToRace(w);
    const longDate = (()=>{ for(let d=0; d<7; d++){ const dt=addDays(weekStart,d); if(dt.getDay()===longDow) return dt; } return weekStart; })();
    const longD = daysBetween(longDate, raceDate);

    let weeklyKm, longKm;
    if(w<nTrain){ weeklyKm = vols[w]; longKm = longs[w]; if(taperDays>0 && longD>0 && longD<=taperDays) longKm = round1(Math.min(longKm, achievedPeakLong*taperLongFactor(raceKm, longD))); }
    const weekHasRace = daysBetween(weekStart, raceDate)>=0 && daysBetween(weekStart, raceDate)<=6;
    if(weekHasRace && taperMode==='none'){ const pre = daysBetween(weekStart, raceDate); weeklyKm = round1(weeklyKm*pre/7); longKm = round1(Math.min(longKm, weeklyKm*longFracCap(raceKm, weeklyKm, runsPerWeek))); }

    const peakBase = w>=nTrain ? Math.max(...weeks.slice(0,nTrain).map(x=>x.targetKm||0), 1) : peakWeeklyKm;
    if(w>=nTrain){ // taper weeks
      const vf = taperVolumeFactor(raceKm, Math.max(0,midD)), lf = longD>0 ? taperLongFactor(raceKm, longD) : 0;
      const soften = f => taperMode==='light' ? 1-(1-f)*0.5 : f;
      weeklyKm = round1(peakBase*soften(vf)); longKm = longD>0 ? round1(achievedPeakLong*soften(lf)) : 0;
    }
    // Daniels: easy runs are 30-60 min. What the week has left for easy days once the long
    // run and the smallest sensible session (warm-up, cool-down, the floor at threshold) are
    // in decides the rest: how many run days it can carry, whether a cutback would starve the
    // runs (Daniels' beginner plans have no recovery weeks, so such a cutback is held), and
    // whether the week is too small for a session at all (then it takes Daniels' beginner
    // structure: equal ~30-min easy runs with strides).
    const minRun = kmForMinutes(30, paces.easyPerKm);
    // The plan promised runsPerWeek days (the whole-plan check above). A week never sheds a
    // promised day for the 30-minute floor: easy runs on promised days may drop to 20 minutes
    // first (judgement: a short easy run on a day the runner asked to run beats a rest day
    // they did not ask for). Days above the promise still need 30 minutes.
    const softRun = kmForMinutes(20, paces.easyPerKm);
    const easyFloorAt = r => r > runsPerWeek ? minRun*0.9 : softRun*0.95;
    const sessionEstKm = vol => QUALITY_WARMUP_KM + QUALITY_COOLDOWN_KM + kmForMinutes(floorMinutesFor('tempo', vol), paces.tempoPerKm);
    const sessionWeek = phase==='taper' || phase==='peak' || (phase==='build' && introducePhase==='build');
    const fixedDays = sessionWeek ? 2 : 1; // long run, plus the session in a session week
    const easyTotalKm = (vol, long) => vol - long - (sessionWeek ? sessionEstKm(vol) : 0);
    const easyRoomKm = (vol, long, runs) => easyTotalKm(vol, long) / Math.max(1, runs-fixedDays);
    let heldCutback = false;
    if(w<nTrain && isCutback && !weekHasRace && easyRoomKm(vols[w], longs[w], runsPerWeek) < minRun){ weeklyKm = levels[w]; longKm = w>0 ? longs[w-1] : longs[w]; heldCutback = true; }
    const countRuns = (easyKm, fixed) => clamp(Math.min(requestedRuns, fixed + Math.floor(easyKm/minRun + 0.1)), 3, 7);
    const countRunsPromised = (easyKm, fixed) => Math.max(countRuns(easyKm, fixed), Math.min(runsPerWeek, clamp(Math.min(requestedRuns, fixed + Math.floor(easyKm/softRun + 0.1)), 3, 7)));
    let runsW = countRunsPromised(easyTotalKm(weeklyKm, longKm), fixedDays);
    let beginnerWeek = w<nTrain && !weekHasRace && easyRoomKm(weeklyKm, longKm, 3) < minRun*0.9;
    const applyBeginner = () => { runsW = clamp(Math.min(requestedRuns, Math.floor(weeklyKm/minRun + 0.05)), 3, 7); longKm = round1(Math.max(weeklyKm/runsW*1.06, minRun)); };
    if(beginnerWeek) applyBeginner();
    // The long run is the week's longest run by definition. With few run days Daniels' 25-30%
    // share can fall below the other runs, so it is lifted to ~10% above the average run.
    const inTaperWindow = taperDays>0 && longD>0 && longD<=taperDays;
    if(!beginnerWeek && w<nTrain && longKm>0 && !inTaperWindow) longKm = round1(Math.max(longKm, Math.min(weeklyKm/runsW*1.06, kmForMinutes(longTimeCapMin(raceKm), paces.longPerKm))));
    const medLongFor = lk => runsW>=5 && !weekHasRace && lk >= unitToKm(11,'mi') && (cls==='half' || cls==='marathon' || cls==='mid');
    // Pfitzinger: a week that carries a medium-long run holds one quality session, not two.
    const nQualityMax = Math.min(nQualityFor(runsW), medLongFor(longKm) ? 1 : 2);
    const qDows = qualityDowsFor(longDow, nQualityMax);

    // quality sessions this week (a held cutback keeps its volume, so it keeps its sessions too)
    const cutWeek = isCutback && !heldCutback;
    const quality = [];
    const t = phase==='build' ? clamp((w-baseCount)/Math.max(buildCount-1,1),0,1) : phase==='peak' ? clamp((w-baseCount-buildCount)/Math.max(peakCount-1,1),0,1) : 1;
    void fitnessRatio;
    // Daniels' beginner plans are easy runs of 30 min with strides and no separate quality day;
    // a week too small to give every run 30 min once a session (with warm-up and cool-down)
    // is in it takes that structure instead.
    // The session outranks an extra run day: a week that cannot hold the session on runsW days
    // sheds run days (down to three) before it falls back to the beginner structure.
    if(sessionWeek && !beginnerWeek && w<nTrain && !weekHasRace){ while(runsW>3 && easyRoomKm(weeklyKm, longKm, runsW) < easyFloorAt(runsW)) runsW--; }
    const roomForQuality = !beginnerWeek && easyRoomKm(weeklyKm, longKm, runsW) >= easyFloorAt(runsW);
    const beginnerNote = () => { if(!warnings.some(x=>/beginner structure/.test(x))) warnings.push(`At ${fmtDist(currentKm,unit,0)}/week the plan follows a beginner structure — easy runs of about 30 minutes with strides, no separate speed session — because a session with its warm-up and cool-down would leave the other runs too short. Structured sessions start once the mileage can carry them.`); };
    if(!roomForQuality && w<nTrain && !weekHasRace && sessionWeek){ beginnerWeek = true; applyBeginner(); beginnerNote(); }
    const wantsQuality = roomForQuality && (phase==='taper' || (phase==='peak') || (phase==='build' && introducePhase==='build'));
    if(wantsQuality && longKm>0 || (phase==='taper' && weeklyKm>0)){
      if(phase==='taper' || weekHasRace){ // race week is race week in every taper mode: one sharpener, no second session
        // Keep intensity, cut volume: one race-specific sharpener at ~60% of a normal session,
        // placed on the primary quality day if it falls >= 3 days before the race.
        const qd = qDows[0];
        const qDate = (()=>{ for(let d=0; d<7; d++){ const dt=addDays(weekStart,d); if(dt.getDay()===qd) return dt; } return null; })();
        const dq = qDate ? daysBetween(qDate, raceDate) : -1;
        if(dq>=3){
          // Keep intensity, shed volume: a race-specific rehearsal three weeks out, a crisp
          // threshold session two weeks out, and a short race-pace tune-up in race week.
          const short = cls==='5k'||cls==='10k';
          const type = dq>14 ? (short ? 'intervals' : 'racepace') : dq>7 ? 'cruise' : (short ? 'reps' : 'racepace');
          const sc = (dq>14 ? 0.75 : dq>7 ? 0.65 : 0.5)*sessionScale;
          const s = sizeQuality(type, cls, 'peak', 0.3, sc, Math.max(weeklyKm, peakWeeklyKm*0.6), Math.max(longKm, achievedPeakLong*0.6), raceKm, paces);
          quality.push({dow:qd, type, scale:sc, ...s});
        }
      } else {
        const dph = danielsPhaseFor(w);
        const rot = rotationFor(dph, cls, isHilly, false);
        const idx = dph==='II' ? (w-baseCount) : dph==='III' ? (w-baseCount-phase2Count) : (w-baseCount-buildCount);
        const type = rot[idx % rot.length];
        const s = sizeQuality(type, cls, phase, t, sessionScale*(cutWeek?0.8:1), weeklyKm, longKm, raceKm, paces);
        quality.push({dow:qDows[0], type, scale:sessionScale*(cutWeek?0.8:1), ...s});
        if(nQualityMax>=2 && !cutWeek){
          const rot2 = rotationFor(dph, cls, isHilly, true);
          let type2 = rot2[idx % rot2.length]; if(type2===type) type2 = rot2[(idx+1)%rot2.length];
          const thr = x => x==='tempo' || x==='cruise' || x==='overunder';
          if(thr(type) && thr(type2)) type2 = rot2.find(x=>!thr(x)) || type2; // two threshold days in a week is one too many
          const s2 = sizeQuality(type2, cls, phase, t, 0.65*sessionScale, weeklyKm, longKm, raceKm, paces);
          quality.push({dow:qDows[1], type:type2, scale:0.65*sessionScale, secondary:true, ...s2});
        }
      }
    }
    // At very low volume the session floors can make a quality day as long as the long run;
    // the long run always stays the week's longest run.
    if(quality.length && longKm>0){
      const maxQ = Math.max(...quality.map(q=>q.km));
      const qTotal = quality.reduce((a,q)=>a+q.km,0);
      const easyDays = Math.max(0, runsW-1-quality.length);
      const needLong = Math.max(longKm, maxQ+0.6);
      const easyEach = easyDays ? (weeklyKm - needLong - qTotal)/easyDays : Infinity;
      let fitRuns = runsW;
      const roomOn = r => (weeklyKm - needLong - quality.reduce((a,q)=>a+q.km,0))/Math.max(1, r-1-quality.length);
      const fitsOn = r => roomOn(r) >= easyFloorAt(r);
      const shedTo = floor => { while(fitRuns>floor && !fitsOn(fitRuns)) fitRuns--; };
      const shortEasy = easyEach < easyFloorAt(runsW);
      const resized = w<nTrain && !weekHasRace && shortEasy;
      if(resized){
        // The easy days come out short. In order (defect 149): days above the promise go
        // first; then the second session (a promised day outranks the optional second
        // session); then promised days down to three (the session outranks a run day).
        const promiseFloor = Math.max(3, Math.min(runsW, runsPerWeek));
        shedTo(promiseFloor);
        if(!fitsOn(fitRuns) && quality.length>1){ quality.pop(); fitRuns = runsW; shedTo(promiseFloor); }
        if(!fitsOn(fitRuns)) shedTo(3);
      }
      if(resized && !fitsOn(fitRuns)){
        // the sized session does not fit even on three days: beginner structure this week
        quality.length = 0; beginnerWeek = true; applyBeginner(); beginnerNote();
      } else if(resized){
        runsW = fitRuns;
        if(longKm < maxQ+0.6) longKm = round1(Math.min(needLong, kmForMinutes(longTimeCapMin(raceKm), paces.longPerKm)));
      } else if(longKm < maxQ+0.6){
        longKm = round1(Math.min(needLong, kmForMinutes(longTimeCapMin(raceKm), paces.longPerKm)));
      }
      if(!beginnerWeek && w<nTrain && !weekHasRace) runsW = Math.max(runsW, countRunsPromised(weeklyKm - longKm - qTotal, 1 + quality.length));
    }
    // Race-pace finish inside the long run (Pfitzinger's marathon-pace long runs; Daniels runs
    // M pace inside long runs in Phases III-IV): half and marathon, from Daniels Phase III
    // through the peak, every other eligible week, never on a cutback or a race-pace session week.
    let longRacePaceKm = 0;
    const hasRacePaceSession = quality.some(q=>q.type==='racepace');
    const mpEligible = (cls==='marathon' || cls==='half') && w<nTrain && !weekHasRace && !isCutback && !hasRacePaceSession && (phase==='peak' || (phase==='build' && danielsPhaseFor(w)==='III')) && longKm >= (cls==='marathon' ? 14 : 12);
    if(mpEligible){
      if(mpWeekCount%2===1) longRacePaceKm = round1(longKm*(cls==='marathon' ? 0.4 : 0.3));
      mpWeekCount++;
    }
    const varietyType = phase==='base' && w%2===1 ? (Math.floor(w/2)%2===0 ? 'fartlek' : 'progression') : null;
    const strides = !roomForQuality ? 2 : phase==='base' || phase==='build' ? 2 : phase==='peak' ? 1 : (midD>2 ? 1 : 0);

    const medLong = medLongFor(longKm);
    const buildOnce = vol => buildWeekDays({weekStart, weeklyKm:vol, longKm, longDow, phase, isCutback, weekIndex:w, quality, runsPerWeek:runsW, promisedRuns:runsPerWeek, strides,
      raceKm, raceDate, paces, varietyType, medLong, longRacePaceKm, isHilly, unit, capRefLongKm: phase==='taper' ? achievedPeakLong*0.7 : 0, levelKm: w<nTrain ? levels[w] : peakBase, minRunMin: (weekHasRace || phase==='taper') ? 20 : 30});
    let built = buildOnce(weeklyKm);
    const runDaysIn = b => b.days.filter(d=>d.km>0).length;
    if(quality.length>1 && w<nTrain && !weekHasRace && runDaysIn(built) < Math.min(runsW, runsPerWeek)){
      // The builder (which also funds strides and caps the recovery day) shed a promised
      // day the sizing pass thought would fit: the second session goes first (defect 149).
      quality.pop(); built = buildOnce(weeklyKm);
    }
    const firstUnplaced = built.unplacedKm;
    if(built.unplacedKm > weeklyKm*0.03 && quality.length){
      // The week can't hold its nominal volume on this many run days: shrink to what fits and
      // re-size the quality sessions against that, so every percentage rule holds for real.
      weeklyKm = round1(weeklyKm - built.unplacedKm);
      quality.forEach(q=>{ Object.assign(q, sizeQuality(q.type, cls, phase==='taper'?'peak':phase, t, q.scale||1, weeklyKm, Math.max(longKm, 4), raceKm, paces)); });
      built = buildOnce(weeklyKm);
    }
    const days = built.days;
    // The taper is measured in days (Bosquet), so easy days of a training week that fall
    // inside the taper window are reduced by the taper's volume factor for that day.
    if(w<nTrain && taperDays>0 && !weekHasRace){
      let removed = 0;
      days.forEach(d=>{ if(d.type==='easy' && d.km>0 && d.daysToRace!=null && d.daysToRace>0 && d.daysToRace<=taperDays){ const vf = taperVolumeFactor(raceKm, d.daysToRace); const f = taperMode==='light' ? 1-(1-vf)*0.5 : vf; const nk = round1(d.km*f); removed += d.km-nk; d.km = nk; } });
      if(removed>0) weeklyKm = round1(weeklyKm - removed);
    }
    if(w>=nTrain && taperDays>0 && !weekHasRace){
      const base = taperVolumeFactor(raceKm, Math.max(0,midD));
      let delta = 0;
      days.forEach(d=>{ if(d.type==='easy' && d.km>0 && d.daysToRace!=null && d.daysToRace>0){ const f = clamp(taperVolumeFactor(raceKm, d.daysToRace)/base, 0.6, 1); const nk = round1(Math.max(d.km*f, Math.min(d.km, kmForMinutes(20, paces.easyPerKm)))); delta += nk-d.km; d.km = nk; } });
      weeklyKm = round1(weeklyKm + delta);
    }
    { const rec = days.find(d=>d.type==='easy' && d.easyRole==='recovery' && d.km>0);
      if(rec){ const others = days.filter(d=>d!==rec && d.type==='easy' && !d.easyVariety && d.easyRole!=='aerobic' && d.km>0 && !(d.daysToRace!=null && d.daysToRace<=2)).map(d=>d.km); if(others.length && rec.km > Math.min(...others)+0.05){ rec.easyRole='easy'; rec.label='Easy Run'; } } }
    if(firstUnplaced>Math.max(1, weeklyKm*0.05) && w<nTrain && !inTaperWindow && !warnings.some(x=>/doesn't fit/.test(x))){
      warnings.push(`From week ${w+1} on, ${fmtDist(w<nTrain ? levels[w] : weeklyKm,unit,0)}/week on ${runsW} running days doesn't fit: easy runs stay between 30 and 60 minutes, so the week comes in under target. Adding a running day is the fix.`);
    }

    // race week / post-race days
    for(let i=0;i<7;i++){
      const d = days[i];
      if(d.daysToRace===0){ days[i] = {...d, type:'race', km:raceKm, label:'Race Day', strides:false, easyRole:null, terrain:null, warmupKm:0, cooldownKm:0, racePaceKm:0, easyVariety:false, progressionEasy:false}; }
      else if(d.daysToRace===1){
        // Day before: rest when tapering; training through keeps a short easy run if one
        // was planned (a hard session there is never right).
        if(taperMode==='none' && d.type!=='rest') days[i] = {...d, type:'easy', km:round1(clamp(kmForMinutes(20, paces.easyPerKm), 2, 5)), label:'Shakeout Jog', easyRole:'recovery', strides:true, hillStrides:false, terrain:null, easyVariety:false, progressionEasy:false, warmupKm:0, cooldownKm:0};
        else days[i] = {...d, type:'rest', km:0, label:'Rest', strides:false, easyRole:null, terrain:null, warmupKm:0, cooldownKm:0, easyVariety:false, progressionEasy:false};
      }
      else if(d.daysToRace===2 && d.type!=='rest' && taperMode!=='none'){ days[i] = {...d, type:'easy', km:round1(clamp(kmForMinutes(20, paces.easyPerKm), 2, 5)), label:'Shakeout Jog', easyRole:'recovery', strides:true, hillStrides:false, terrain:null, easyVariety:false, progressionEasy:false, warmupKm:0, cooldownKm:0}; }
      else if(d.daysToRace===2 && taperMode==='none' && isLegDemandingDay(d)){ days[i] = {...d, type:'easy', km:round1(Math.min(d.km, kmForMinutes(40, paces.easyPerKm))), label:'Easy Run', easyRole:'easy', strides:true, hillStrides:false, terrain:null, easyVariety:false, progressionEasy:false, warmupKm:0, cooldownKm:0, racePaceKm:0}; }
      else if(d.daysToRace!=null && d.daysToRace<0){ days[i] = {...d, type:'rest', km:0, label:'Rest', strides:false, easyRole:null, terrain:null, warmupKm:0, cooldownKm:0, easyVariety:false, progressionEasy:false}; }
    }
    // Two days out is a shakeout, never a rest day (Pfitzinger: a short run with strides two
    // days before; Daniels: an E day). If that slot came out as rest, the nearest easy run
    // moves into it - or, when the week is short of its run days, a shakeout is added.
    if(taperMode!=='none'){
      const i2 = days.findIndex(d=>d.daysToRace===2);
      if(i2>=0 && days[i2].type==='rest'){
        const shake = base => ({...base, type:'easy', km:round1(clamp(kmForMinutes(20, paces.easyPerKm), 2, 5)), label:'Shakeout Jog', easyRole:'recovery', strides:true, hillStrides:false, terrain:null, easyVariety:false, progressionEasy:false, warmupKm:0, cooldownKm:0, racePaceKm:0});
        const runDays = days.filter(d=>d.km>0).length;
        const cand = days.map((d,i)=>({d,i})).filter(x=>x.d.type==='easy' && !x.d.easyVariety && x.d.daysToRace!=null && x.d.daysToRace>=3).sort((a,b)=>a.d.daysToRace-b.d.daysToRace)[0];
        days[i2] = shake(days[i2]);
        if(cand && runDays >= requestedRuns) days[cand.i] = {...days[cand.i], type:'rest', km:0, label:'Rest', strides:false, hillStrides:false, easyRole:null, terrain:null, warmupKm:0, cooldownKm:0, easyVariety:false, progressionEasy:false, racePaceKm:0};
      }
    }
    finishWeekDays(days, raceKm);
    const minDaysToRace = Math.min(...days.map(d=>d.daysToRace));
    placeStrengthDays(days, setup.strengthDows, setup.strengthPerWeek, phase, w, {minDaysToRace, weekInBlock, strengthCutoffDays, trainThrough: taperMode==='none', equipment: setup.equipment, longPerKm: paces.longPerKm, prevNames: strengthNamesBefore(weeks[weeks.length-1])});

    weeks.push({weekIndex:w, runsPerWeek: runsW, levelKm: w<nTrain ? levels[w] : peakBase, phase, danielsPhase: w<nTrain ? danielsPhaseFor(w) : 'IV', isCutback: isCutback && !heldCutback, beginnerStructure: beginnerWeek, weekStart:fmtDate(weekStart), targetKm:round1(days.reduce((s,d)=>s+d.km,0)), plannedKm: weekHasRace ? round1(days.reduce((s,d)=>s+(d.type==='race'?0:d.km),0)) : weeklyKm, nominalKm: (w<nTrain && !beginnerWeek && !heldCutback) ? vols[w] : weeklyKm, paces, days, baselineVdot:weekVdot, daysToRaceAtStart: daysBetween(weekStart, raceDate)});
  }

  // A plan made mid-week starts today, not last Sunday: the days of week one before the
  // start date are blank (no run, no strength, nothing to log, credit or miss). The week's
  // nominal volume is unchanged for the step rule; its target is what the remaining days hold.
  const planStartDate = setup.planStartDate ? parseDate(setup.planStartDate) : null;
  if(planStartDate && planStartDate > weekStart0 && weeks.length){
    const w0 = weeks[0];
    w0.days = w0.days.map(d => parseDate(d.date) < planStartDate ? blankDayBeforeStart(d) : d);
    w0.partialStart = true; w0.targetKm = round1(w0.days.reduce((s,d)=>s+d.km,0));
    refreshStrengthWorkouts(w0.days, w0.phase, w0.weekIndex, {equipment:setup.equipment, minDaysToRace:w0.daysToRaceAtStart, strengthCutoffDays});
  }
  return {
    startDate: planStartDate ? fmtDate(planStartDate) : fmtDate(weekStart0),
    generatedAt:new Date().toISOString(), engineVersion:ENGINE_VERSION, raceDate:setup.raceDate, raceDistanceKm:raceKm, totalWeeks,
    athlete:{races:athlete.races, weeklyKm:athlete.weeklyKm, longestKm:athlete.longestKm, vdot:athlete.vdot, marathonSec:athlete.marathonSec},
    startVdot, endVdot, buildWeeksCount:nTrain, rampWeeks, taperDays, taperWeeks:nTaper, taperMode,
    goalRacePerKm: setup.goalTimeSec ? racePerKm : null, racePerKm,
    prediction, goalStatus: goal.status, peakWeeklyKm: achievedPeakWeekly(weeks, nTrain, peakWeeklyKm), peakLongKm: achievedPeakLongKm(weeks, achievedPeakLong), warnings, buildPace, runsPerWeek: requestedRuns, runsWeekOne: runsPerWeek, longTimeCapMin: longTimeCapMin(raceKm), phaseCounts,
    paces:weeks[0].paces, weeks,
  };
}

// Eases a week after a light one: easy and long runs are scaled toward the target, the key
// session is kept as written, a second session becomes an easy run when the cut is deep,
// and no run drops below 3 km. The nominal volume (plannedKm) is untouched so the step rule
// still reads the plan as written; the week records what it was eased from.
function easeWeek(plan, weekIndex, targetKm){
  const w = plan.weeks[weekIndex]; if(!w) return null;
  const isQ = d => QUALITY_TYPES.includes(d.type) && d.type!=='long' && !d.easyVariety;
  const runs = w.days.filter(d=>d.km>0 && d.type!=='race');
  const qualityKm = runs.filter(isQ).reduce((s,d)=>s+d.km,0);
  const easyLongKm = runs.filter(d=>!isQ(d)).reduce((s,d)=>s+d.km,0);
  if(easyLongKm<=0) return null;
  const f = clamp((targetKm - qualityKm)/easyLongKm, 0.5, 1);
  if(f>=0.98) return null;
  const fromKm = round1(runs.reduce((s,d)=>s+d.km,0));
  w.days = w.days.map(d=>{
    if(!(d.km>0) || d.type==='race') return d;
    if(isQ(d)){
      if(f<0.8 && d.secondary){
        const km = round1(Math.max(3, d.km*f));
        return {...d, type:'easy', label:TYPE_LABELS.easy, km, secondary:false, warmupKm:0, cooldownKm:0, qualityKm:0, structuredKm:0, workKm:0, strides:false, paceKey2:null, desc2:null, ...buildWorkoutMeta({type:'easy', km, easyRole:null}, plan.raceDistanceKm)};
      }
      return d;
    }
    return {...d, km: round1(Math.max(3, d.km*f)), racePaceKm: d.racePaceKm ? round1(d.racePaceKm*f) : d.racePaceKm};
  });
  w.targetKm = round1(w.days.reduce((s,d)=>s+d.km,0));
  w.eased = {fromKm, toKm: w.targetKm, factor: round1(f)};
  recomputeStrengthFocus(w.days);
  return w;
}
function blankDayBeforeStart(d){
  return {...d, type:'rest', km:0, label:'Rest', beforeStart:true, strength:false, strengthFocus:null, strides:false, hillStrides:false, easyRole:null, terrain:null,
    warmupKm:0, cooldownKm:0, qualityKm:0, structuredKm:0, workKm:0, easyVariety:false, progressionEasy:false, racePaceKm:0, paceKey:null, paceKey2:null, desc2:null,
    descBase:'Before the plan started', notesOverride:null, treadmill:false, treadmillHills:false};
}
// What the plan actually built (the nominal ramp can sit above what the run days carry).
function achievedPeakWeekly(weeks, nTrain, fallback){ const t = weeks.filter(w=>nTrain==null || w.weekIndex<nTrain).map(w=>w.targetKm||0); return t.length ? round1(Math.max(...t)) : fallback; }
function achievedPeakLongKm(weeks, fallback){ const t = weeks.flatMap(w=>w.days.filter(d=>d.type==='long').map(d=>d.km||0)); return t.length ? round1(Math.max(...t)) : (fallback||0); }

/* ============================= general (non-race) plans ============================= */
const PLAN_KIND_META = {
  speed:      { label:'Build Speed',    weeksMin:4, weeksMax:16, weeksDefault:8,  hint:'6–12 weeks is the typical effective window for a focused speed block.' },
  distance:   { label:'Build Distance', weeksMin:4, weeksMax:52, weeksDefault:10, hint:'Longer, patient ramps are safer than short aggressive ones.' },
  maintenance:{ label:'Maintenance',    weeksMin:1, weeksMax:52, weeksDefault:6,  hint:'No natural end point — regenerate to keep going whenever you like.' },
  recovery:   { label:'Recovery',       weeksMin:1, weeksMax:6,  weeksDefault:2,  hint:'Past 4 weeks this stops being "recovery" — consider Maintenance or Build Distance instead.' },
};
function finishGeneralPlan(setup, weeks, startVdot, endVdot, extra){
  const lastDay = weeks[weeks.length-1].days[6];
  const athlete = buildAthlete(setup);
  const runsUsed = Math.max(...weeks.map(w=>w.days.filter(d=>d.km>0).length));
  const shortfall = weeks.some(w=>w.plannedKm && w.targetKm < w.plannedKm*0.92);
  const fewer = (extra && extra.runsRequested) && runsUsed < extra.runsRequested ? [`${extra.runsRequested} running days at ${fmtDist(athlete.weeklyKm, setup.units||'km', 0)}/week would make some easy runs shorter than 30 minutes, the minimum worth running, so the plan uses ${runsUsed} days. Add mileage and the extra day comes back.`] : [];
  const warnings = ((extra && extra.extraWarnings) || []).concat(fewer).concat(shortfall ? [`With ${runsUsed} running days, ${fmtDist(athlete.weeklyKm, setup.units||'km', 0)}/week means very long easy days. The plan caps easy runs below the long run and lets the week come in under target — adding a running day would fix that.`] : []);
  return {
    runsPerWeek: runsUsed, longTimeCapMin: (setup.planKind==='distance' && setup.distanceGoalMetric==='longest') ? 195 : 150,
    peakWeeklyKm: achievedPeakWeekly(weeks, null, 0), peakLongKm: achievedPeakLongKm(weeks, 0),
    generatedAt:new Date().toISOString(), engineVersion:ENGINE_VERSION, planKind:setup.planKind,
    athlete:{races:athlete.races, weeklyKm:athlete.weeklyKm, longestKm:athlete.longestKm, vdot:athlete.vdot, marathonSec:athlete.marathonSec},
    raceDate:lastDay.date, raceDistanceKm:null, totalWeeks:weeks.length,
    startVdot, endVdot, buildWeeksCount:weeks.length, rampWeeks:Math.max(weeks.length-1,1),
    goalRacePerKm:null, paces:weeks[0].paces, weeks, warnings, ...(extra||{}), runsRequested: undefined, extraWarnings: undefined,
  };
}
function generalWeekCommon(setup){
  const athlete = buildAthlete(setup);
  const currentKm = Math.max(5, athlete.weeklyKm||10);
  const minEasyKm = kmForMinutes(30, athlete.zones.easyPerKm); // Daniels: easy runs 30-60 min
  const requestedRuns = clamp(setup.runsPerWeek || runsPerWeekFor(currentKm), 3, 7);
  const runsForKm = km => clamp(Math.min(requestedRuns, Math.max(3, Math.floor((km*0.85)/minEasyKm + 0.1))), 3, 7);
  return {athlete, currentKm, minEasyKm, requestedRuns, runsForKm, longDow:setup.longDow ?? 0, runsPerWeek: runsForKm(currentKm), weekStart0: startOfWeek(setup._dayOne || todayDate(), setup.weekStartDow), unit:setup.units||'km', isHilly:false};
}
// Build Speed: 3:1 waves, two quality sessions (when the week has >= 4 runs), long run held
// near 25%, strength twice a week - the evidence-backed dose for economy gains.
function generateSpeedPlan(setup, dayOneOverride){
  const c = generalWeekCommon({...setup, _dayOne:dayOneOverride});
  const weeks = setup.weeks;
  const startVdot = c.athlete.vdot, endVdot = startVdot + Math.min(2, weeks/6);
  const nQ = c.runsPerWeek>=5 ? 2 : 1;
  const qDows = qualityDowsFor(c.longDow, nQ);
  const list = [];
  for(let w=0; w<weeks; w++){
    const weekStart = addDays(c.weekStart0, w*7);
    const cycle = Math.floor(w/4), inCycle = w%4; let isCutback = inCycle===3 && w<weeks-1;
    const weeklyKm = round1(Math.max(3*c.minEasyKm, c.currentKm*(1+Math.min(cycle*0.04,0.12))*(isCutback?0.85:1+0.04*inCycle)));
    let runs = Math.max(c.runsPerWeek, c.runsForKm(weeklyKm)); // the promised days are held (defect 149)
    if(isCutback && weeklyKm <= 3*c.minEasyKm+0.05) isCutback = false; // the floor week cannot be cut
    const vdot = startVdot + (endVdot-startVdot)*(weeks<=1?1:w/(weeks-1));
    const paces = zonesForVdot(c.athlete, vdot); paces.racePerKm = null;
    const longKm = round1(clamp(weeklyKm*(c.runsPerWeek<=4 ? 0.32 : 0.27), 6, kmForMinutes(120, paces.longPerKm)));
    const rot = ['tempo','intervals','cruise','hills','reps','tempo'];
    const type = rot[w%rot.length];
    const s = sizeQuality(type, '10k', inCycle>=2?'peak':'build', inCycle/3, isCutback?0.8:1, weeklyKm, longKm, 10, paces);
    const quality = [{dow:qDows[0], type, ...s}];
    if(nQ>=2 && !isCutback){ let t2 = ['hills','fartlek','cruise','progression'][w%4]; if(t2===type) t2 = ['hills','fartlek','cruise','progression'][(w+1)%4]; const s2 = sizeQuality(t2, '10k', 'build', 0.5, 0.65, weeklyKm, longKm, 10, paces); quality.push({dow:qDows[1], type:t2, secondary:true, ...s2}); }
    let longKmAdj = Math.max(longKm, round1(Math.min(Math.max(...quality.map(q=>q.km))+0.6, kmForMinutes(150, paces.longPerKm))));
    const qTotal = quality.reduce((a,q)=>a+q.km,0), easyDays = Math.max(1, runs-1-quality.length);
    let beginnerStructure = false;
    if((weeklyKm - longKmAdj - qTotal)/easyDays < c.minEasyKm*0.9){ quality.length = 0; longKmAdj = longKm; beginnerStructure = true; runs = c.runsForKm(weeklyKm); } // a beginner-structure week is judged by its own rule: ~30-minute runs
    let built = buildWeekDays({weekStart, weeklyKm, longKm:longKmAdj, longDow:c.longDow, phase:'build', isCutback, weekIndex:w, quality, runsPerWeek:runs, promisedRuns:c.runsPerWeek, strides:beginnerStructure?2:1, raceKm:10, paces, medLong:false, unit:c.unit});
    if(quality.length>1 && built.days.filter(d=>d.km>0).length < runs){ quality.pop(); built = buildWeekDays({weekStart, weeklyKm, longKm:longKmAdj, longDow:c.longDow, phase:'build', isCutback, weekIndex:w, quality, runsPerWeek:runs, promisedRuns:c.runsPerWeek, strides:1, raceKm:10, paces, medLong:false, unit:c.unit}); } // a promised day outranks the second session (defect 149)
    finishWeekDays(built.days, 10);
    placeStrengthDays(built.days, setup.strengthDows, setup.strengthPerWeek==null?2:setup.strengthPerWeek, isCutback?'cutback':'build', w, {weekInBlock:inCycle, equipment: setup.equipment, longPerKm: paces.longPerKm, prevNames: strengthNamesBefore(list[list.length-1])});
    list.push({weekIndex:w, runsPerWeek: built.days.filter(d=>d.km>0).length, phase:isCutback?'cutback':'build', isCutback, beginnerStructure, weekStart:fmtDate(weekStart), targetKm:round1(built.days.reduce((s,d)=>s+d.km,0)), plannedKm:weeklyKm, paces, days:built.days, baselineVdot:vdot});
  }
  const beginnerNote = list.some(x=>x.beginnerStructure) ? [`At ${fmtDist(c.currentKm, c.unit, 0)}/week some weeks follow a beginner structure — easy runs of about 30 minutes with strides, no separate speed session — because a session with its warm-up and cool-down would leave the other runs too short.`] : [];
  const out = finishGeneralPlan(setup, list, startVdot, endVdot, {runsRequested: c.requestedRuns, runsWeekOne: c.runsPerWeek}); out.warnings = out.warnings.concat(beginnerNote); return out;
}
const DISTANCE_LONG_FRACTION = 0.28;
function generateDistancePlan(setup, dayOneOverride){
  const c = generalWeekCommon({...setup, _dayOne:dayOneOverride});
  const weeks = setup.weeks;
  const metric = setup.distanceGoalMetric;
  const fromKm = setup.distanceGoalCurrentKm||c.currentKm, toKm = setup.distanceGoalTargetKm||fromKm;
  const paces = zonesForVdot(c.athlete, c.athlete.vdot); paces.racePerKm = null;
  const list = [];
  let prevVal = fromKm, prevFull = fromKm;
  for(let w=0; w<weeks; w++){
    const weekStart = addDays(c.weekStart0, w*7);
    const t = weeks<=1 ? 1 : w/(weeks-1);
    let isCutback = w>0 && w<weeks-1 && (w%4===3);
    if(isCutback && metric!=='longest' && (prevFull*0.85)/c.runsForKm(prevFull*0.85) < c.minEasyKm) isCutback = false;
    if(isCutback && metric==='longest' && prevFull*0.78 < c.minEasyKm*1.06) isCutback = false; // a cutback long run that would sit under a 30-minute easy run is held too // Daniels' beginner plans have no recovery weeks: a cutback that starves 30-minute runs is held
    // Weekly volume: Daniels' step rule
    // block with Pfitzinger's recovery week in it. Longest run: Higdon - about a mile a week.
    let val;
    if(metric==='longest'){ val = w===0 ? fromKm : isCutback ? prevFull*0.78 : Math.min(prevFull + unitToKm(1,'mi'), toKm); }
    else { if(w>0 && w%4===0) prevFull = Math.min(prevFull + unitToKm(c.runsForKm(prevFull), 'mi'), toKm); val = isCutback ? prevFull*0.85 : prevFull; }
    if(!isCutback && metric==='longest') prevFull = val;
    prevVal = val;
    let weeklyKm, longKm;
    if(metric==='longest'){ longKm = round1(Math.min(val, kmForMinutes(195, paces.longPerKm))); weeklyKm = round1(Math.max(longKm/DISTANCE_LONG_FRACTION, c.currentKm)); if(isCutback && list.length) weeklyKm = round1(Math.min(weeklyKm, list[list.length-1].plannedKm*0.85)); }
    else weeklyKm = round1(val);
    const runs = Math.max(c.runsPerWeek, c.runsForKm(weeklyKm)); // the promised days are held (defect 149)
    if(metric!=='longest') longKm = round1(Math.min(weeklyKm*(runs<=4 ? 0.33 : DISTANCE_LONG_FRACTION), kmForMinutes(150, paces.longPerKm)));
    const built = buildWeekDays({weekStart, weeklyKm, longKm, longDow:c.longDow, phase:'base', isCutback, weekIndex:w, quality:[], runsPerWeek:runs, promisedRuns:c.runsPerWeek, strides:1, raceKm:10, paces, medLong:runs>=5, unit:c.unit});
    finishWeekDays(built.days, 10);
    placeStrengthDays(built.days, setup.strengthDows, setup.strengthPerWeek==null?1:setup.strengthPerWeek, isCutback?'cutback':'base', w, {weekInBlock:w%4, equipment: setup.equipment, longPerKm: paces.longPerKm, prevNames: strengthNamesBefore(list[list.length-1])});
    list.push({weekIndex:w, runsPerWeek: built.days.filter(d=>d.km>0).length, beginnerStructure: weeklyKm/runs < c.minEasyKm, phase:isCutback?'cutback':'base', isCutback, weekStart:fmtDate(weekStart), targetKm:round1(built.days.reduce((s,d)=>s+d.km,0)), plannedKm:weeklyKm, paces, days:built.days, baselineVdot:c.athlete.vdot});
  }
  const extraWarnings = [];
  if(metric!=='longest' && prevFull < toKm*0.98){
    const weeksNeeded = distanceWeeksNeeded(fromKm, toKm, c.runsForKm(fromKm));
    extraWarnings.push(`${weeks} weeks reaches about ${fmtDist(prevFull, c.unit, 0)}/week, not ${fmtDist(toKm, c.unit, 0)}: the plan adds at most ${c.runsForKm(fromKm)} miles at a time and holds each level for a four-week block. About ${weeksNeeded} weeks gets there; the plan builds what it safely can.`);
  }
  return finishGeneralPlan(setup, list, c.athlete.vdot, c.athlete.vdot, {runsRequested: c.requestedRuns, runsWeekOne: c.runsPerWeek, extraWarnings});
}
function generateMaintenancePlan(setup, dayOneOverride){
  const c = generalWeekCommon({...setup, _dayOne:dayOneOverride});
  const weeks = setup.weeks;
  const paces = zonesForVdot(c.athlete, c.athlete.vdot); paces.racePerKm = null;
  const longKm = round1(clamp(c.currentKm*(c.runsPerWeek<=4 ? 0.33 : DISTANCE_LONG_FRACTION), 6, kmForMinutes(120, paces.longPerKm)));
  const qDows = qualityDowsFor(c.longDow, 1);
  const list = [];
  for(let w=0; w<weeks; w++){
    const weekStart = addDays(c.weekStart0, w*7);
    const type = w%3===2 ? 'cruise' : 'tempo';
    const s = sizeQuality(type, '10k', 'build', 0.5, 0.9, c.currentKm, longKm, 10, paces);
    let longKmAdj = Math.max(longKm, round1(Math.min(s.km+0.6, kmForMinutes(150, paces.longPerKm))));
    // Daniels' beginner structure when the session would leave the easy runs under 30 minutes
    let quality = [{dow:qDows[0], type, ...s}];
    if((c.currentKm - longKmAdj - s.km)/Math.max(1, c.runsPerWeek-2) < c.minEasyKm*0.9){ quality = []; longKmAdj = longKm; }
    const built = buildWeekDays({weekStart, weeklyKm:c.currentKm, longKm:longKmAdj, longDow:c.longDow, phase:'maintenance', isCutback:false, weekIndex:w, quality, runsPerWeek:c.runsPerWeek, promisedRuns:c.runsPerWeek, strides:quality.length?1:2, raceKm:10, paces, medLong:false, unit:c.unit});
    finishWeekDays(built.days, 10);
    placeStrengthDays(built.days, setup.strengthDows, setup.strengthPerWeek==null?1:setup.strengthPerWeek, 'maintenance', w, {weekInBlock:w%4, equipment: setup.equipment, longPerKm: paces.longPerKm, prevNames: strengthNamesBefore(list[list.length-1])});
    list.push({weekIndex:w, runsPerWeek: c.runsPerWeek, phase:'maintenance', isCutback:false, beginnerStructure: quality.length===0, weekStart:fmtDate(weekStart), targetKm:round1(built.days.reduce((s,d)=>s+d.km,0)), plannedKm:c.currentKm, paces, days:built.days, baselineVdot:c.athlete.vdot});
  }
  return finishGeneralPlan(setup, list, c.athlete.vdot, c.athlete.vdot, {runsWeekOne: c.runsPerWeek});
}
function generateRecoveryPlan(setup, dayOneOverride){
  const c = generalWeekCommon({...setup, _dayOne:dayOneOverride});
  const weeks = setup.weeks;
  const paces = zonesForVdot(c.athlete, c.athlete.vdot); paces.racePerKm = null;
  const fit = Math.floor(c.currentKm*0.65/(c.minEasyKm*0.9));
  const runs = clamp(Math.min(Math.max(c.requestedRuns-1, 3), fit), 2, 4);
  const list = [];
  for(let w=0; w<weeks; w++){
    const weekStart = addDays(c.weekStart0, w*7);
    const t = weeks<=1 ? 1 : w/(weeks-1);
    const weeklyKm = round1(c.currentKm*(0.55+0.20*t));
    const longKm = round1(Math.min(Math.max(weeklyKm*(runs<=4 ? 0.33 : DISTANCE_LONG_FRACTION), weeklyKm/runs*1.06), kmForMinutes(120, paces.longPerKm)));
    const built = buildWeekDays({weekStart, weeklyKm, longKm, longDow:c.longDow, phase:'recovery', isCutback:false, weekIndex:w, quality:[], runsPerWeek:runs, strides:0, raceKm:10, paces, medLong:false, unit:c.unit});
    finishWeekDays(built.days, 10);
    built.days.forEach(d=>{ if(d.type==='long'){ d.paceKey='easyPerKm'; d.descBase='Longer easy run at easy pace ({pace}) — relaxed, no pace pressure'; } });
    // Strength comes back in steps (defect 183): week one upper body only (one session, the
    // legs are still repairing), week two one light leg session, then leg work at "maintain"
    // level so the plan ends with the strength the runner came in with. None if the runner
    // chose none.
    const sp = setup.strengthPerWeek==null ? 1 : setup.strengthPerWeek;
    const strengthPhase = w>=2 ? 'peak' : 'recovery';
    const sOpts = {equipment: setup.equipment, maxLower: w===0 ? 0 : w===1 ? 1 : 2, strengthPhase, prevNames: strengthNamesBefore(list[list.length-1])};
    placeStrengthDays(built.days, setup.strengthDows, w===0 ? Math.min(sp, 1) : sp, 'recovery', w, sOpts);
    list.push({strengthPhase, strengthMaxLower: sOpts.maxLower, weekIndex:w, runsPerWeek: runs, phase:'recovery', isCutback:false, weekStart:fmtDate(weekStart), targetKm:round1(built.days.reduce((s,d)=>s+d.km,0)), plannedKm:weeklyKm, paces, days:built.days, baselineVdot:c.athlete.vdot});
  }
  return finishGeneralPlan(setup, list, c.athlete.vdot, c.athlete.vdot, {runsWeekOne: c.runsPerWeek});
}
function generateGeneralPlan(setup, dayOneOverride){
  if(setup.planKind==='speed') return generateSpeedPlan(setup, dayOneOverride);
  if(setup.planKind==='distance') return generateDistancePlan(setup, dayOneOverride);
  if(setup.planKind==='maintenance') return generateMaintenancePlan(setup, dayOneOverride);
  if(setup.planKind==='recovery') return generateRecoveryPlan(setup, dayOneOverride);
  return generatePlan(setup, dayOneOverride);
}

/* ============================= onboarding helpers ============================= */
// Daniels' step rule as the generator applies it: add (run days) miles, hold for a four-week block.
function distanceWeeksNeeded(fromKm, toKm, runsPerWeek){
  const stepKm = unitToKm(clamp(Math.round(runsPerWeek||4), 3, 7), 'mi');
  return 4*Math.ceil((toKm-fromKm)/stepKm - 1e-6) + 1;
}
function distanceGoalWarning(fromKm, toKm, weeks, runsPerWeek){
  if(!fromKm || !toKm || !weeks || toKm<=fromKm) return null;
  const weeksNeeded = distanceWeeksNeeded(fromKm, toKm, runsPerWeek);
  if(weeks < weeksNeeded) return `The safe rule — add about ${clamp(Math.round(runsPerWeek||4),3,7)} miles a week at a time and hold it for four weeks — needs about ${weeksNeeded} weeks for that jump. In ${weeks} week${weeks===1?'':'s'} the plan builds what it safely can; a longer plan or a lower target gets you all the way.`;
  return null;
}
// Cheap, generator-consistent preview of whether the long run can reach race readiness.
function raceLongRunWarning(raceDistanceKm, raceDate, trainingStartDate, currentWeeklyKm, longRunEmphasis, unit, longestRecentRunKm, runsPerWeek){
  if(!raceDistanceKm || !raceDate || !(currentWeeklyKm>=0)) return null;
  const raceDateP = parseDate(raceDate);
  const anchor = trainingStartDate ? parseDate(trainingStartDate) : todayDate();
  if(anchor>=raceDateP) return null;
  const weekStart0 = startOfWeek(anchor);
  const totalWeeks = Math.max(1, Math.ceil((daysBetween(weekStart0, raceDateP)+1)/7));
  const taperDays = taperDaysFor(raceDistanceKm);
  let nTrain = 0; while(nTrain<totalWeeks && daysBetween(addDays(weekStart0, nTrain*7+3), raceDateP) > taperDays) nTrain++;
  const peakWeekly = targetPeakWeeklyKm(raceDistanceKm, Math.max(5,currentWeeklyKm), longRunEmphasis, nTrain);
  const peakLong = peakLongTargetKm(raceDistanceKm, peakWeekly, longRunEmphasis, runsPerWeek);
  const step = (raceDistanceKm>=40 ? 2.0 : raceDistanceKm>=21 ? 1.6 : 1.3);
  const start = longestRecentRunKm>0 ? longestRecentRunKm : Math.max(5, currentWeeklyKm*0.26);
  const achievable = Math.min(peakLong, start + step*Math.max(nTrain-1-Math.floor(nTrain/4),0));
  if((peakLong-achievable)/peakLong < 0.20 || achievable >= (raceDistanceKm>=40 ? raceDistanceKm*0.75 : raceDistanceKm)) return null;
  return `${totalWeeks} weeks isn't quite enough to build the long run to a race-ready ${fmtDist(peakLong,unit,0)} from where you are — it will top out around ${fmtDist(achievable,unit,0)}. Consider a later race date, or treat this one as a strong training race rather than a time goal.`;
}

/* ============================= validation ============================= */
// Returns a list of rule violations. Empty means the plan obeys every coaching invariant the
// engine promises. Used by tests/ and available in the browser console for any saved plan.
function validatePlan(plan, setup){
  const v = [];
  const raceKm = plan.raceDistanceKm;
  const isRace = raceKm!=null;
  const weeks = plan.weeks;
  weeks.forEach(w=>{
    if(w.partialStart) return; // a mid-week start: the first week holds whatever days remain
    // A week that contains race day has post-race rest days; judge its sessions against the
    // volume it was planned at, not the truncated total.
    const actualTot = w.days.reduce((s,d)=>s+(d.type==='race'?0:d.km),0);
    const containsRace = w.days.some(d=>d.type==='race');
    const tot = Math.max(w.plannedKm||0, actualTot, containsRace && plan.peakWeeklyKm ? plan.peakWeeklyKm*0.6 : 0);
    const long = w.days.find(d=>d.type==='long');
    const q = w.days.filter(d=>QUALITY_TYPES.includes(d.type) && d.type!=='long' && !d.easyVariety);
    const easy = w.days.filter(d=>d.type==='easy' || d.easyVariety);
    const p = w.paces;
    const wk = `w${w.weekIndex+1}`;
    q.forEach(d=>{
      const qk = Math.max(0, (d.qualityKm!=null ? d.qualityKm : d.km-(d.warmupKm||0)-(d.cooldownKm||0)));
      const raceWeekLike = w.phase==='taper' || (w.daysToRaceAtStart!=null && w.daysToRaceAtStart<=7) || w.days.some(x=>x.daysToRace!=null && x.daysToRace>=0 && x.daysToRace<=2);
      const taperF = raceWeekLike ? 0.7 : 1;
      if(['tempo','cruise','overunder'].includes(d.type)){
        const tMin = minutesForKm(qk, p.tempoPerKm);
        const capT = Math.max((raceWeekLike?0.15:0.10)*Math.max(tot, w.plannedKm||0, w.levelKm||0), kmForMinutes(floorMinutesFor('tempo', w.plannedKm||tot), p.tempoPerKm)*taperF*1.3); // floor + whole-rep rounding
        const repTol = (()=>{ const m = (d.descBase||'').match(/× (\d+)m/); return m ? Number(m[1])/2000 : 0; })();
        if(!containsRace && qk > capT+(tot<20?0.6:0.3)+repTol) v.push(`${wk} ${d.type}: ${qk.toFixed(1)} km at threshold > 10% of ${tot.toFixed(1)} km week (and above the 20-min floor)`);
        if(tMin > 41) v.push(`${wk} ${d.type}: ${tMin.toFixed(0)} min at threshold (>40)`);
        if(isRace && raceKm>=10 && qk >= raceKm) v.push(`${wk} ${d.type}: threshold distance ${qk.toFixed(1)} >= race distance`);
      }
      if(d.type==='intervals'){ const capI = Math.max(Math.min(0.08*tot, 10)*(raceWeekLike?1.5:1), kmForMinutes(floorMinutesFor('intervals', w.plannedKm||tot), p.intervalPerKm)*taperF*1.3, 2.4); if(!containsRace && qk > capI+(tot<20?0.6:0.3)) v.push(`${wk} intervals: ${qk.toFixed(1)} km > 8% of week / 10 km (and above the 12-min floor)`); }
      if(d.type==='reps'){ if(qk > Math.max(0.05*tot*(raceWeekLike?1.5:1), 2.1)+0.25) v.push(`${wk} reps: ${qk.toFixed(1)} km > 5% of week`); }
      const longInTaper = long && long.daysToRace!=null && long.daysToRace>=0 && long.daysToRace<=(plan.taperDays||0);
      if(long && long.km>0 && d.km >= long.km && w.phase!=='taper' && !longInTaper && (w.plannedKm||tot) >= 28) v.push(`${wk} ${d.type} day ${d.km} km >= long run ${long.km} km`);
      if(WARMUP_ELIGIBLE_TYPES.includes(d.type) && !(d.warmupKm>=1)) v.push(`${wk} ${d.type}: no warm-up`);
      if(!raceWeekLike && !w.isCutback && !d.secondary){
        const volRef = w.plannedKm || tot;
        const fT = floorMinutesFor('tempo', volRef), fI = floorMinutesFor('intervals', volRef);
        if(['tempo','cruise','overunder'].includes(d.type) && minutesForKm(qk, p.tempoPerKm) < fT*0.8-0.5) v.push(`${wk} ${d.type}: only ${minutesForKm(qk, p.tempoPerKm).toFixed(0)} min at threshold (floor ${fT.toFixed(0)})`);
        if(d.type==='intervals' && minutesForKm(qk, p.intervalPerKm) < fI*0.8-0.5) v.push(`${wk} intervals: only ${minutesForKm(qk, p.intervalPerKm).toFixed(0)} min at I pace (floor ${fI.toFixed(0)})`);
      }
    });
    if(long && long.km>0){
      const share = long.km/tot;
      const inTaperWindow = w.days.some(d=>d.daysToRace!=null && d.daysToRace>=0 && d.daysToRace<=(plan.taperDays||0)); // easy days inside the window are trimmed, so the share rule does not apply
      const cap = isRace ? Math.max(longFracCap(raceKm, tot, w.runsPerWeek||4)+0.06, (w.runsPerWeek||4)<=3 ? 0.38 : 0) : ((w.runsPerWeek||4)<=2 ? 0.56 : 0.42);
      const fewDaysPlan = (plan.warnings||[]).some(x=>/running days/.test(x));
      if(w.phase!=='taper' && !containsRace && !inTaperWindow && share > cap && !fewDaysPlan && long.km>=9) v.push(`${wk} long run ${long.km} km = ${(share*100).toFixed(0)}% of week (cap ${(cap*100).toFixed(0)}%)`);
      const lMin = minutesForKm(long.km, p.longPerKm);
      if(lMin > (plan.longTimeCapMin || (isRace ? longTimeCapMin(raceKm) : 150))+5) v.push(`${wk} long run ${lMin.toFixed(0)} min exceeds time cap`);
    }
    easy.forEach(d=>{
      if(long && long.km>0 && d.km >= long.km && w.phase!=='taper') v.push(`${wk} easy day ${d.km} km >= long run`);
      const min = minutesForKm(d.km, p.easyPerKm);
      const easyCeil = interp([[64,60],[97,90]], Math.max(w.levelKm||0, w.plannedKm||tot))*1.12;
      if(d.easyRole!=='aerobic' && min > easyCeil && w.phase!=='taper') v.push(`${wk} easy run ${min.toFixed(0)} min (ceiling ${easyCeil.toFixed(0)})`);
      if(d.easyRole==='aerobic' && d.km > unitToKm(16,'mi')+0.3) v.push(`${wk} medium-long run ${d.km} km (Pfitzinger: 11-16 mi)`);
      if(d.label!=='Shakeout Jog' && min < ((w.beginnerStructure || w.phase==='recovery') ? 21 : (w.runsPerWeek <= (plan.runsWeekOne||99) ? 18.5 : 25)) && w.phase!=='taper' && !containsRace && d.daysToRace!=null && d.daysToRace>Math.max(2, plan.taperDays||0)) v.push(`${wk} easy run only ${min.toFixed(0)} min (Daniels: 30 min minimum)`);
    });
    // hard-day spacing
    const hard = w.days.filter(d=>isLegDemandingDay(d));
    for(let i=0;i<hard.length;i++) for(let j=i+1;j<hard.length;j++){ if(circularDayDist(hard[i].dow, hard[j].dow)<2) v.push(`${wk} hard days back-to-back: ${hard[i].label} / ${hard[j].label}`); }
    // strength: never lower-body the day before a hard run; none in final 10 days
    w.days.forEach((d,i)=>{
      if(!d.strength) return;
      const next = w.days[(i+1)%7];
      if(d.strengthFocus!=='upper' && isKeySessionDay(next)) v.push(`${wk} lower-body strength on ${d.label} before ${next.label}`);
      const cutoff = (plan.taperMode||'full')==='none' ? 1 : (plan.taperMode==='light' ? 5 : 10);
      if(d.daysToRace!=null && d.daysToRace<=cutoff && d.daysToRace>=0) v.push(`${wk} strength inside the final ${cutoff} days`);
      if(d.type==='race') v.push(`${wk} strength on race day`);
    });
    // intensity distribution: quality km (incl. long-run race-pace) <= ~30% of volume
    // race-pace running is counted at half weight: it is specific, not hard in the T/I sense
    const hardKm = q.reduce((s,d)=>s+(d.qualityKm||0)*(d.type==='racepace'?0.5:1),0) + (long ? (long.racePaceKm||0)*0.5 : 0);
    if(tot>0 && hardKm/tot > (tot<35 ? 0.5 : tot<50 ? 0.4 : 0.35) && w.phase!=='taper' && !containsRace) v.push(`${wk} hard running ${(100*hardKm/tot).toFixed(0)}% of week (>35%)`);
  });
  // a session week has a session (build/peak, race week excepted; a 3-run beginner week is the only exemption)
  weeks.forEach(w=>{
    if(w.partialStart) return;
    if(!isRace || !(w.phase==='build' || w.phase==='peak')) return;
    if(w.days.some(d=>d.type==='race' || (d.daysToRace!=null && d.daysToRace>=0 && d.daysToRace<=2))) return;
    const hasSession = w.days.some(d=>QUALITY_TYPES.includes(d.type) && !d.easyVariety && d.type!=='long');
    if(!hasSession && !w.beginnerStructure) v.push(`w${w.weekIndex+1} ${w.phase} week without a quality session`);
  });
  // week-over-week growth and taper
  const vols = weeks.map(w=>w.days.reduce((s,d)=>s+(d.type==='race'?0:d.km),0));
  const nominal = weeks.map((w,i)=>w.plannedKm!=null ? w.plannedKm : vols[i]);
  const stepKm = unitToKm(plan.runsWeekOne || plan.runsPerWeek || (setup && setup.runsPerWeek) || 5, 'mi');
  for(let i=1;i<vols.length;i++){
    if(weeks[i].phase==='taper' || weeks[i].phase==='recovery' || weeks[i-1].isCutback) continue;
    if((plan.warnings||[]).some(x=>/running days/.test(x))) continue;
    // Daniels: a step is at most (sessions per week) miles; 'faster' allows 10% a week
    const allowed = (plan.buildPace==='faster' ? Math.max(stepKm, nominal[i-1]*0.10) : stepKm) + 0.5;
    if(nominal[i] - Math.max(nominal[i-1], nominal[i-2]||0) > allowed) v.push(`w${i+1} volume up ${(nominal[i]-nominal[i-1]).toFixed(1)} km over previous week (Daniels step is ${stepKm.toFixed(1)} km)`);
  }
  if(isRace && setup){
    const cur = setup.currentWeeklyKm||0;
    const fewDays = (plan.warnings||[]).some(x=>/running days/.test(x));
    if(weeks.length>1 && !weeks[0].partialStart && vols[0] < cur*0.93 && !fewDays && !(setup.maxWeeklyKm>0 && setup.maxWeeklyKm<cur)) v.push(`week 1 volume ${vols[0].toFixed(1)} below current ${cur.toFixed(1)}`);
    const peak = Math.max(...vols);
    if((raceKm<=10) && peak > Math.max(cur*1.27, 40)+0.5) v.push(`peak ${peak.toFixed(1)} km exceeds +25% over current for a short race`);
    // a real taper, measured in days before the race rather than calendar weeks
    const taperMode = plan.taperMode||'full';
    if(plan.totalWeeks > 2 && plan.buildWeeksCount>=5 && taperMode!=='none'){
      const lightF = taperMode==='light' ? 0.18 : 0;
      const allDays = weeks.flatMap(w=>w.days);
      const kmIn = (lo,hi) => allDays.filter(d=>d.daysToRace>=lo && d.daysToRace<=hi && d.type!=='race').reduce((s,d)=>s+d.km,0);
      const peakVol = Math.max(...weeks.slice(0, plan.buildWeeksCount).map((w,i)=>w.plannedKm||vols[i]));
      const cls = raceClass(raceKm);
      const last7 = (kmIn(1,6) + 0.5*kmIn(7,7))/peakVol;
      // Small weeks are dominated by fixed-size items (a 20-min session, a shakeout), so the
      // percentage caps loosen below ~30 km/week.
      const smallF = peakVol < 40 ? 0.10 : 0;
      const cap7 = (cls==='marathon' ? 0.65 : cls==='half' ? 0.72 : cls==='mid' ? 0.78 : 0.90) + smallF; // a 7-day 5K/10K taper straddles the last peak days
      if(taperMode==='full'){ if(last7 > cap7+0.05) v.push(`final 7 days carry ${(100*last7).toFixed(0)}% of peak weekly volume (cap ${(100*(cap7+lightF)).toFixed(0)}%)`); }
      if((cls==='marathon' || cls==='half') && taperMode==='full'){ const prev7 = (kmIn(9,13) + 0.5*(kmIn(8,8)+kmIn(14,14)))/peakVol; const cap14 = (cls==='marathon' ? 0.85 : 0.95) + smallF; if(prev7 > cap14) v.push(`days 8-14 before the race carry ${(100*prev7).toFixed(0)}% of peak (cap ${(100*cap14).toFixed(0)}%)`); }
      const raceDay = allDays.find(d=>d.type==='race');
      if(!raceDay) v.push('no race day');
      const hardLate = allDays.filter(d=>d.daysToRace>=1 && d.daysToRace<=2 && isLegDemandingDay(d));
      if(hardLate.length) v.push('hard session within 2 days of the race');
    }
  }
  return v;
}

/* ============================= fitness projection ============================= */
/* Three numbers for the Progress tab: fitness at the start of the plan, fitness now, and
   fitness if the rest of the plan is completed - all in VDOT, all turned into race times by
   projectRaceTime so they share one model (Vickers & Vertosick above 40 km with the mileage
   term, Riegel 1.07 below).

   "Now" is evidence-led, in Daniels' order of trust:
   1. A race result resets fitness outright (Daniels: VDOT comes from races).
   2. The scheduled gain - about one VDOT per six weeks of quality training (Daniels) - is
      credited only for quality sessions actually logged. Daniels gives the rate; crediting
      it per completed session is judgement.
   3. Logged quality sessions nudge it: tempos and over/unders through the threshold %VO2max,
      cruise, interval and rep sessions through their own %VO2max once the rep time is known.
      One session moves it a fraction of its own reading and the sum is capped at +/-2 VDOT,
      so a tempo run too hard never counts for more than a race would - judgement.
   4. Two weeks of running under half the planned volume start a slow decline of 0.5 VDOT per
      further week, capped at 2. Mujika & Padilla (2000) report VO2max falling 4-14% over
      2-8 weeks of detraining; the per-week figure sits inside that range (judgement).
   "If you complete the plan" adds the scheduled gain still to come, in full. */
const FITNESS = {
  halfLifeDays:21, sessionCapUp:2, sessionCapDown:3, totalCap:2, damping:1.5, recentSessions:5, lookbackDays:42,
  // racepace: a controlled segment at race pace, not an all-out effort, so it weighs least
  // (owner decision 2026-10-12: count it, at a lower weight than the threshold sessions)
  typeWeight:{tempo:1, overunder:0.8, cruise:1, intervals:0.8, reps:0.5, racepace:0.4},
  lowWindowDays:14, lowFraction:0.5, decayPerWeek:0.5, decayCap:2,
  potentialBand:0.6, noEvidenceBand:1.0,
};
// Pace of the quality portion of a logged tempo-type run: back the warm-up and cool-down
// out at easy pace, then whatever time is left belongs to the effort.
// A logged run can carry its parts (warm-up, main set, cool-down) as the runner timed them.
// The main set, when entered, is the real effort pace and replaces every estimate (defect 154:
// a fast warm-up and cool-down made the estimated race-pace portion look far too quick).
const LOG_PARTS = ['warmup','main','cooldown'];
function logMainPart(log){
  const m = log && Array.isArray(log.parts) ? log.parts.find(x=>x && x.part==='main') : null;
  return (m && m.km>0 && m.sec>0) ? m : null;
}
function effortPaceSecPerKm(day, log, easyPaceSecPerKm){
  const main = logMainPart(log);
  if(main) return main.sec/main.km;
  const blended = log.durationSec/log.distanceKm;
  const easyKm = (day.warmupKm||0)+(day.cooldownKm||0);
  if(!(easyKm>0.15) || !(log.distanceKm>easyKm+0.3) || !(easyPaceSecPerKm>0)) return blended;
  const qKm = log.distanceKm-easyKm, qSec = Math.max(0, log.durationSec-easyKm*easyPaceSecPerKm);
  return qSec>0 ? qSec/qKm : blended;
}
// Rep distance for an interval-type day, read from its own session text ("5 × 800m ...").
function repMetersForDay(day){
  if(!day || !day.descBase) return null;
  const m = day.descBase.match(/(\d+) × (\d+)m/);
  return m ? Number(m[2]) : null;
}
function projectFitness(plan, logs, today, opts){
  today = today || todayDate(); opts = opts || {};
  const out = {startVdot: plan.startVdot, nowVdot:null, potentialVdot:null, anchor:null, earnedGain:0, remainingGain:0, workoutAdjust:0, decay:0, lowDays:0, evidence:[], raceLogs:[], sessionsDone:0, sessionsDue:0, nowBand:0, potentialBand:FITNESS.potentialBand, recentWeeklyKm:null};
  if(plan.startVdot==null || !plan.weeks || !plan.weeks.length) return out;
  const planStart = parseDate(plan.weeks[0].weekStart);
  const byDate = {}; plan.weeks.forEach(w=>w.days.forEach(d=>{ byDate[d.date] = {day:d, week:w}; }));
  const inPlan = (logs||[]).filter(l=>l && l.distanceKm>0 && l.durationSec>0 && parseDate(l.date)>=planStart && parseDate(l.date)<=today);

  // 1. Anchor: the most recent race in the plan, else the setup fitness.
  const races = inPlan.filter(l=>l.kind==='race' && l.distanceKm>=3).sort((a,b)=>a.date<b.date?1:-1);
  let anchorVdot = plan.startVdot, anchorDate = planStart, anchorKind = 'start';
  out.raceLogs = races.map(r=>({date:r.date, distanceKm:r.distanceKm, durationSec:r.durationSec, vdot: round1(vdotFromRace(r.distanceKm, r.durationSec))}));
  if(races.length){ anchorVdot = vdotFromRace(races[0].distanceKm, races[0].durationSec); anchorDate = parseDate(races[0].date); anchorKind = 'race'; }
  out.anchor = {kind:anchorKind, date:fmtDate(anchorDate), vdot:round1(anchorVdot)};

  // Weeks before the tracking start ("I've been training, skip the old runs") are taken as
  // done in full - owner decision: a runner who says they have been training gets credit for it.
  const trackingStart = opts.trackingStart ? parseDate(opts.trackingStart) : planStart;
  // 2. Scheduled gain, credited per completed quality session since the anchor.
  const rampWeeks = plan.weeks.filter(w=>w.phase==='build' || w.phase==='peak');
  const totalGain = Math.max(0, (plan.endVdot!=null ? plan.endVdot : plan.startVdot) - plan.startVdot);
  const gPerWeek = rampWeeks.length ? totalGain/rampWeeks.length : 0;
  const isSession = d => d.km>0 && QUALITY_TYPES.includes(d.type) && d.type!=='long';
  const loggedDates = new Set(inPlan.filter(l=>l.kind!=='race').map(l=>l.date));
  let earned = 0, remaining = 0, done = 0, due = 0;
  rampWeeks.forEach(w=>{
    const sessions = w.days.filter(isSession);
    const wEnd = addDays(parseDate(w.weekStart), 6);
    if(!sessions.length){ if(wEnd<=today){ if(wEnd>anchorDate) earned += gPerWeek; } else remaining += gPerWeek; return; }
    const per = gPerWeek/sessions.length;
    sessions.forEach(d=>{
      const dd = parseDate(d.date);
      if(dd>today){ remaining += per; return; }
      if(dd<=anchorDate) return; // already reflected in the race result
      due++;
      if(dd<trackingStart || loggedDates.has(d.date)){ earned += per; done++; }
    });
  });
  out.earnedGain = round1(earned); out.remainingGain = round1(remaining); out.sessionsDone = done; out.sessionsDue = due;

  // 3. Workout evidence since the anchor.
  const samples = [];
  inPlan.filter(l=>l.kind!=='race').forEach(l=>{
    const hit = byDate[l.date]; if(!hit) return;
    const {day, week} = hit; const dd = parseDate(l.date);
    if(dd<=anchorDate || daysBetween(dd, today) > FITNESS.lookbackDays) return;
    const type = day.type; let pace = null, pct = null, implied = null;
    if(type==='tempo' || type==='overunder'){
      const baseVdot = week.baselineVdot!=null ? week.baselineVdot : plan.startVdot;
      pace = effortPaceSecPerKm(day, l, zonesForPlanVdot(plan, baseVdot).easyPerKm); pct = THRESHOLD_PCT;
    } else if((type==='cruise' || type==='intervals' || type==='reps') && l.repSec>0 && l.repMeters>0){
      pace = l.repSec/(l.repMeters/1000); pct = type==='cruise' ? THRESHOLD_PCT : type==='intervals' ? INTERVAL_PCT : REP_PCT;
    } else if(type==='racepace' && plan.raceDistanceKm>0 && logMainPart(l)){
      // Race pace counts only with the main set entered (defect 158). It is measured against
      // the race pace the projection itself predicts at the fitness expected now, so running
      // exactly that pace changes nothing; faster or slower moves fitness by the difference
      // between the two race-equivalent VDOTs. The projection's own race model is used (not
      // the raw VDOT curve), so a marathon's deliberately conservative pace is "on target".
      const main = logMainPart(l), raceKm = plan.raceDistanceKm, expectedVdot = anchorVdot + earned;
      const actualPace = main.sec/main.km, expectedSec = projectRaceTime(plan, expectedVdot, raceKm).sec;
      if(actualPace>120 && actualPace<900 && expectedSec>0) implied = expectedVdot + (vdotFromRace(raceKm, actualPace*raceKm) - vdotFromRace(raceKm, expectedSec));
    }
    if(implied==null){
      if(pace==null || !(pace>120 && pace<900)) return;
      implied = impliedVdotFromPace(pace, pct);
    }
    const delta = clamp(implied - (anchorVdot + earned), -FITNESS.sessionCapDown, FITNESS.sessionCapUp);
    const weight = (FITNESS.typeWeight[type]||0.5) * Math.pow(0.5, daysBetween(dd, today)/FITNESS.halfLifeDays);
    samples.push({date:l.date, type, impliedVdot: round1(implied), delta: round1(delta), weight: Math.round(weight*100)/100});
  });
  samples.sort((a,b)=>a.date<b.date?1:-1);
  const recent = samples.slice(0, FITNESS.recentSessions);
  const sumW = recent.reduce((s,x)=>s+x.weight, 0);
  let adjust = sumW>0 ? recent.reduce((s,x)=>s+x.weight*x.delta, 0)/(sumW+FITNESS.damping) : 0;
  adjust = clamp(adjust, -FITNESS.totalCap, FITNESS.totalCap);
  out.evidence = recent; out.workoutAdjust = round1(adjust);

  // 4. Detraining: two weeks under half the planned volume, then a slow decline.
  // Missing logs are only evidence of missed running once the runner has started logging:
  // nothing before the tracking start ("skip the old runs") or before the first logged run
  // counts, and a runner who has logged nothing at all is not assumed to have stopped.
  const firstLog = inPlan.length ? inPlan.map(l=>parseDate(l.date)).sort((a,b)=>a-b)[0] : null;
  const evidenceStart = firstLog ? new Date(Math.max(planStart, trackingStart, firstLog)) : null;
  const lowWindow = endDate => {
    if(!evidenceStart) return false;
    const start = addDays(endDate, -(FITNESS.lowWindowDays-1));
    if(start<evidenceStart || endDate<=anchorDate) return false;
    let planned = 0, logged = 0;
    for(let i=0;i<FITNESS.lowWindowDays;i++){ const h = byDate[fmtDate(addDays(start,i))]; if(h && h.day.type!=='race') planned += h.day.km||0; }
    inPlan.forEach(l=>{ const d = parseDate(l.date); if(d>=start && d<=endDate) logged += l.distanceKm; });
    return planned>0 && logged < planned*FITNESS.lowFraction;
  };
  let lowDays = 0;
  if(lowWindow(today)){ lowDays = FITNESS.lowWindowDays; let k=1; while(k<180 && lowWindow(addDays(today,-k))){ lowDays++; k++; } }
  const decay = Math.min(FITNESS.decayCap, Math.max(0, lowDays-FITNESS.lowWindowDays)/7*FITNESS.decayPerWeek);
  out.lowDays = lowDays; out.decay = round1(decay);

  const nowExact = anchorVdot + earned + adjust - decay;
  out.nowVdot = round1(nowExact); out.potentialVdot = round1(nowExact + remaining);
  out.nowVdotExact = nowExact; out.potentialVdotExact = nowExact + remaining; // race times use these, so day one reads exactly as the start
  const strength = anchorKind==='race' ? 1 : Math.min(1, sumW/2);
  out.nowBand = Math.round((1-strength)*FITNESS.noEvidenceBand*10)/10;

  // Mileage actually run over the last eight weeks, for the marathon model's mileage term.
  const eightWeeksAgo = addDays(today, -55);
  const weeksOfLogs = Math.min(8, Math.max(1, Math.ceil((daysBetween(planStart, today)+1)/7)));
  const recentKm = inPlan.filter(l=>parseDate(l.date)>=eightWeeksAgo).reduce((s,l)=>s+l.distanceKm, 0);
  out.recentWeeklyKm = weeksOfLogs>=3 && recentKm>0 ? round1(recentKm/weeksOfLogs) : null;
  return out;
}
// Start / now / potential as race times at `km`, each with its range. The marathon model's
// mileage term uses the mileage that applies to each number: setup mileage at the start,
// recent logged mileage now (setup mileage until three weeks of logs exist), the plan's
// peak for the potential.
function fitnessProjections(plan, logs, today, km, goalSec, opts){
  const f = projectFitness(plan, logs, today, opts);
  if(f.nowVdot==null) return null;
  const a = plan.athlete || {};
  const at = (vdot, band, weeklyKm) => {
    const mid = projectRaceTime(plan, vdot, km, weeklyKm);
    const fast = band ? projectRaceTime(plan, vdot+band, km, weeklyKm) : mid;
    const slow = band ? projectRaceTime(plan, vdot-band, km, weeklyKm) : mid;
    return {vdot: round1(vdot), sec: mid.sec, lowSec: Math.min(mid.lowSec, fast.lowSec), highSec: Math.max(mid.highSec, slow.highSec), paceSecPerKm: mid.sec/km};
  };
  const start = at(f.startVdot, 0, a.weeklyKm);
  const now = at(f.nowVdotExact!=null ? f.nowVdotExact : f.nowVdot, f.nowBand, f.recentWeeklyKm!=null ? f.recentWeeklyKm : a.weeklyKm);
  const peakKm = Math.max(plan.peakWeeklyKm||0, a.weeklyKm||0) || a.weeklyKm;
  const potential = at(f.potentialVdotExact!=null ? f.potentialVdotExact : f.potentialVdot, f.potentialBand, peakKm);
  let goal = null;
  if(goalSec>0){
    const status = goalSec>=potential.sec ? 'inside' : goalSec>=potential.lowSec ? 'edge' : 'beyond';
    goal = {sec: goalSec, status};
  }
  return {start, now, potential, goal, fitness: f};
}

// Which logged runs moved the "now" projection, and by how much. Each run is judged on the
// day it was logged: the projection with that run against the projection without it, every
// earlier run in place, evaluated at the run's own date. That is the movement the runner saw
// when they logged it (later runs and the evidence half-life do not rewrite it). Newest first.
// reasons: 'race' (reset the anchor), 'session' (banked its share of the scheduled gain),
// 'pace-up' / 'pace-down' (its pace implied a fitness above / below the number so far),
// 'volume-up' (lifted the recent volume out of the detraining window).
function projectionImpacts(plan, logs, today, km, opts){
  today = today || todayDate(); opts = opts || {};
  if(!plan || plan.startVdot==null || !plan.weeks || !plan.weeks.length) return [];
  const sorted = (logs||[]).filter(l=>l && l.distanceKm>0 && l.durationSec>0)
    .sort((a,b)=> a.date<b.date ? -1 : a.date>b.date ? 1 : String(a.createdAt||'').localeCompare(String(b.createdAt||'')));
  const byDate = {}; plan.weeks.forEach(w=>w.days.forEach(d=>{ byDate[d.date] = d; }));
  const out = [];
  sorted.forEach((l, i)=>{
    const dd = parseDate(l.date); if(dd>today) return;
    const pb = fitnessProjections(plan, sorted.slice(0,i), dd, km, 0, opts);
    const pa = fitnessProjections(plan, sorted.slice(0,i+1), dd, km, 0, opts);
    if(!pb || !pa) return;
    const deltaSec = Math.round(pa.now.sec - pb.now.sec); // negative = faster
    const fb = pb.fitness, fa = pa.fitness, reasons = [];
    if(fa.anchor.kind==='race' && fa.anchor.date===l.date && (fb.anchor.kind!=='race' || fb.anchor.date!==l.date)) reasons.push('race');
    if(fa.earnedGain > fb.earnedGain+0.001) reasons.push('session');
    if(fa.workoutAdjust > fb.workoutAdjust+0.04) reasons.push('pace-up');
    if(fa.workoutAdjust < fb.workoutAdjust-0.04) reasons.push('pace-down');
    if(fa.decay < fb.decay-0.001) reasons.push('volume-up');
    if(deltaSec===0 && !reasons.length) return;
    const day = byDate[l.date] || null;
    const sample = fa.evidence.find(e=>e.date===l.date) || null;
    out.push({id:l.id||null, date:l.date, type: l.kind==='race' ? 'race' : (day ? day.type : null), distanceKm:l.distanceKm, durationSec:l.durationSec,
      repSec:l.repSec||null, repMeters:l.repMeters||null, deltaSec, nowSec: pa.now.sec, beforeSec: pb.now.sec, reasons, impliedVdot: sample ? sample.impliedVdot : null});
  });
  return out.reverse();
}

return {
  FITNESS, effortPaceSecPerKm, repMetersForDay, projectFitness, fitnessProjections, projectionImpacts, easeWeek,
  KM_PER_MI, ENGINE_VERSION, pad2, uid, clamp, round1, fmtDate, parseDate, addDays, daysBetween, startOfWeek, todayDate,
  kmToUnit, unitToKm, fmtDist, interp, parseDurationToSec, secToClock, distanceWeeksNeeded, paceStr, speedStr, paceOrSpeedStr, circularDayDist,
  kmForMinutes, minutesForKm,
  vo2FromVelocity, velocityFromVO2, pctMaxForDurationMin, vdotFromRace, paceSecPerKmFromVdotPct, predictedTimeMinFromVdot,
  predictedPaceSecPerKmFromVdot, impliedVdotFromPace, EASY_PCT, THRESHOLD_PCT, INTERVAL_PCT, REP_PCT, paceZonesFromVdot,
  LOG_PARTS, logMainPart, shownPartsFor, riegelSec, vvMarathonSecModel1, vvMarathonSecModel2, tandaMarathonSec, predictRace, assessGoal, buildAthlete, zonesForVdot, zonesForPlanVdot, projectRaceTime,
  raceLabelKm, runsPerWeekFor,
  QUALITY_TYPES, WARMUP_ELIGIBLE_TYPES, STRIDES_ELIGIBLE_TYPES, STRIDES_REPS, STRIDES_EXTRA_KM, HILL_STRIDES_EXTRA_KM, QUALITY_WARMUP_KM, QUALITY_COOLDOWN_KM,
  TYPE_LABELS, isLegDemandingDay, isKeySessionDay, structuredEffort, buildWorkoutMeta,
  STRENGTH_EXERCISES, OPTIONAL_EXTRAS, strengthSwapOptions, SWAP_FAMILIES, EQUIPMENT, DEFAULT_EQUIPMENT, equipmentSet, resolveExercise, STRENGTH_TIME_MIN, lowerStrengthTierForPhase, buildLowerStrengthWorkout, buildUpperStrengthWorkout,
  placeStrengthDays, recomputeStrengthFocus, refreshStrengthWorkouts, strengthNamesBefore, rebuildLoggedSession, strengthSlotRole, buildCustomStrength, strengthWarmup, extraSwapFamily, exerciseMenu, lineForExercise, EXERCISE_CATEGORIES, strengthMinutes, exerciseCatalog, searchExercises, lineForVariant, workoutReview, EXERCISE_ROLES, suggestedOrder,
  qualityDowsFor, deriveScheduleFromLongDow, evenlySpacedPositions, scheduleWarnings,
  raceClass, taperDaysFor, taperVolumeFactor, taperLongFactor, targetPeakWeeklyKm, peakLongTargetKm, longFracCap, longTimeCapMin,
  qualityMinutes, floorMinutesFor, sizeQuality, buildWeekDays, generatePlan,
  PLAN_KIND_META, generateSpeedPlan, generateDistancePlan, generateMaintenancePlan, generateRecoveryPlan, generateGeneralPlan,
  distanceGoalWarning, raceLongRunWarning, validatePlan,
};
});
