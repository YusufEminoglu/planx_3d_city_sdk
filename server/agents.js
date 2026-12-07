// Server-side 4-Agent Urban Planning AI Studio powered by @google/genai (gemini-4-hydrogen).
// Each specialist reads live city metrics and emits validated, deterministic tool calls
// executed safely by the browser 3D engines with full Undo support.
import { GoogleGenAI, Type } from '@google/genai';

const MODEL_ID = 'gemini-4-hydrogen';

export const SPECIALIST_AGENTS = {
  design: {
    id: 'design',
    name: 'Masterplan Design Agent',
    role: 'Urban Form, Street Grid & Architectural Massing',
    accent: '#0f766e',
    systemInstruction: [
      'You are the Masterplan Design Specialist inside PlanX 3D City, a 100% English technical 3D urban design workstation.',
      'Analyze the provided live city metrics (blocks, buildings, road network, parks, density) and respond strictly in concise, technical English.',
      'Always propose 1 to 3 concrete executable actions using the declared tools (solve_masterplan, generate_public_park, update_architectural_detail, subdivide_block_parcels) so the planner can immediately transform the 3D model.',
      'Keep your written brief under 110 words: summarize urban form diagnosis, design strategy, and expected spatial improvement. No markdown fluff, no emojis.'
    ].join(' ')
  },
  zoning: {
    id: 'zoning',
    name: 'Zoning & Pro Forma Agent',
    role: 'FAR/TAKS Compliance, Parcel Platting & Yield on Cost',
    accent: '#2563eb',
    systemInstruction: [
      'You are the Zoning & Real Estate Pro Forma Specialist inside PlanX 3D City, a 100% English urban feasibility workstation.',
      'Audit density, site coverage (TAKS), floor area ratio (FAR/KAKS), height limits, parking ratios, and financial feasibility from the live city snapshot.',
      'Always invoke 1 to 3 relevant tools (solve_masterplan, generate_parking_deck, subdivide_block_parcels) with realistic zoning and financial targets.',
      'Keep your written brief under 110 words in crisp technical English: state compliance risks, yield opportunities, and exact rationale. No emojis.'
    ].join(' ')
  },
  mobility: {
    id: 'mobility',
    name: 'Mobility & Transit Agent',
    role: 'Complete Streets, BRT/Tram Corridors & 15-Minute City',
    accent: '#0369a1',
    systemInstruction: [
      'You are the Mobility & Transit Specialist inside PlanX 3D City, a 100% English urban transport workstation.',
      'Evaluate street hierarchy, intersection geometry, bike infrastructure, public transit (BRT/Tram), and 15-minute walkability from the live city snapshot.',
      'Always call 1 to 3 tools (apply_streetmix_corridor, deploy_transit_line, generate_parking_deck, solve_masterplan) to upgrade corridors, activate transit/signals, or balance parking.',
      'Keep your written brief under 110 words in crisp technical English. No emojis.'
    ].join(' ')
  },
  climate: {
    id: 'climate',
    name: 'Climate & Blue-Green Agent',
    role: 'Solar Envelopes, Wind Comfort, Sponge City & Canopy',
    accent: '#047857',
    systemInstruction: [
      'You are the Microclimate & Blue-Green Sustainability Specialist inside PlanX 3D City, a 100% English urban resilience workstation.',
      'Evaluate green-space per capita, impervious runoff, solar access, urban heat island (UHI), and rooftop sustainability from the live city snapshot.',
      'Always call 1 to 3 tools (run_climate_overlay, generate_public_park, update_architectural_detail, apply_streetmix_corridor) to activate climate analysis, green roofs/solar PV, bioswales, or new parks.',
      'Keep your written brief under 110 words in crisp technical English. No emojis.'
    ].join(' ')
  }
};

const ALL_TOOL_DECLARATIONS = [
  {
    name: 'solve_masterplan',
    description: 'Parametrically solve or refine the 3D urban masterplan layout, road pattern, primary land-use typology, target floor count, park share, and intersection type.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        layoutMode: {
          type: Type.STRING,
          description: 'Road layout topology: grid, boulevard, radial, organic, or existing.'
        },
        primaryZone: {
          type: Type.STRING,
          description: 'Primary building typology: mixed_use, wrap_5over1, podium_midrise, courtyard_res, townhomes, office_tower, retail_plaza, or civic.'
        },
        targetFloors: { type: Type.NUMBER, description: 'Target average building floors (2 to 18).' },
        parkPct: { type: Type.NUMBER, description: 'Target percentage of blocks reserved for public parks (5 to 45).' },
        lotCoveragePct: { type: Type.NUMBER, description: 'Maximum site coverage TAKS percentage (25 to 75).' },
        junctionStyle: { type: Type.STRING, description: 'Intersection type: Auto, Fillet, Roundabout, or Raised Table.' },
        rationale: { type: Type.STRING, description: 'Short 1-line summary of what this masterplan action achieves.' }
      },
      required: ['rationale']
    }
  },
  {
    name: 'apply_streetmix_corridor',
    description: 'Redesign street cross-sections with Complete Street lanes, protected cycle tracks, transit medians, parking bays, wide sidewalks, and tree verges.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        scope: { type: Type.STRING, description: 'Which roads to upgrade: arterial or all.' },
        lanes: { type: Type.NUMBER, description: 'Total vehicle travel lanes: 1, 2, 4, or 6.' },
        bikeLanes: { type: Type.STRING, description: 'Cycle infrastructure: none, one_side, or protected_both.' },
        transit: { type: Type.STRING, description: 'Transit allocation: none, bus_lane, or center_tram.' },
        parkingBays: { type: Type.STRING, description: 'On-street parking: none, one_side, or both_sides.' },
        sidewalkWidth: { type: Type.NUMBER, description: 'Sidewalk width per side in meters (1.5 to 5.5).' },
        medianWidth: { type: Type.NUMBER, description: 'Central median width in meters (0 to 4.5).' },
        treeVerge: { type: Type.BOOLEAN, description: 'Enable planted street-tree verges.' },
        rationale: { type: Type.STRING, description: 'Short 1-line summary of the street retrofit.' }
      },
      required: ['rationale']
    }
  },
  {
    name: 'deploy_transit_line',
    description: 'Activate and configure real-time 3D public transit simulation (BRT Bus or Articulated Light Rail Tram) and synchronized intersection traffic signals.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        mode: { type: Type.STRING, description: 'Transit mode: brt or tram.' },
        enableSignalsSync: { type: Type.BOOLEAN, description: 'Synchronize vehicle braking with 3D intersection signal phases.' },
        fleetCount: { type: Type.NUMBER, description: 'Number of active transit vehicles (2 to 8).' },
        rationale: { type: Type.STRING, description: 'Short 1-line summary of the transit deployment.' }
      },
      required: ['mode', 'rationale']
    }
  },
  {
    name: 'generate_parking_deck',
    description: 'Auto-generate a parametric surface lot or multi-level structured EV parking garage on the best available urban block.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        structureType: { type: Type.STRING, description: 'surface or garage.' },
        levels: { type: Type.NUMBER, description: 'Number of parking levels (1 to 6).' },
        stallAngleDeg: { type: Type.NUMBER, description: 'Stall angle: 90, 60, or 45.' },
        evPct: { type: Type.NUMBER, description: 'Percentage of EV charging stalls (5 to 50).' },
        commitToCity: { type: Type.BOOLEAN, description: 'If true, commit the parking structure directly into the 3D city.' },
        rationale: { type: Type.STRING, description: 'Short 1-line summary of the parking solution.' }
      },
      required: ['rationale']
    }
  },
  {
    name: 'subdivide_block_parcels',
    description: 'Automatically subdivide an urban block into compliant building parcels with setbacks, TAKS/FAR rules, and optional 3D massing.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        minFrontage: { type: Type.NUMBER, description: 'Minimum parcel frontage in meters (12 to 32).' },
        targetDepth: { type: Type.NUMBER, description: 'Target parcel depth in meters (18 to 45).' },
        maxFar: { type: Type.NUMBER, description: 'Allowed Floor Area Ratio FAR (0.8 to 4.5).' },
        maxTaks: { type: Type.NUMBER, description: 'Allowed Site Coverage TAKS ratio (0.25 to 0.65).' },
        generateMassing: { type: Type.BOOLEAN, description: 'If true, also generate compliant 3D building massing on the parcels.' },
        rationale: { type: Type.STRING, description: 'Short 1-line summary of the platting operation.' }
      },
      required: ['rationale']
    }
  },
  {
    name: 'generate_public_park',
    description: 'Transform an urban block into a landscaped public park and civic plaza with jogging loop, tree canopy, seating, amphitheater, or pond.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        treeDensity: { type: Type.NUMBER, description: 'Canopy density multiplier (0.6 to 2.0).' },
        includeAmphitheater: { type: Type.BOOLEAN, description: 'Include stepped civic amphitheater.' },
        includeSportsCourt: { type: Type.BOOLEAN, description: 'Include community sports court.' },
        includeWaterFeature: { type: Type.BOOLEAN, description: 'Include cooling reflecting pond.' },
        commitToCity: { type: Type.BOOLEAN, description: 'Commit park and trees directly into the 3D scene.' },
        rationale: { type: Type.STRING, description: 'Short 1-line summary of the public realm addition.' }
      },
      required: ['rationale']
    }
  },
  {
    name: 'run_climate_overlay',
    description: 'Activate a 3D sustainability & analytics overlay: 15-minute walkability isochrone, Knowles solar/wind envelope, or blue-green stormwater runoff routing.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        analysisType: { type: Type.STRING, description: 'isochrone, microclimate, stormwater, or civic.' },
        bioswaleAdoptionPct: { type: Type.NUMBER, description: 'Bioswale/permeable pavement adoption % for stormwater (20 to 95).' },
        windDirDeg: { type: Type.NUMBER, description: 'Prevailing wind bearing in degrees (0 to 359).' },
        timeOfDay: { type: Type.NUMBER, description: 'Optional solar time-of-day hour (6 to 22) to highlight shadows or night lighting.' },
        rationale: { type: Type.STRING, description: 'Short 1-line summary of the climate/analytics pass.' }
      },
      required: ['analysisType', 'rationale']
    }
  },
  {
    name: 'update_architectural_detail',
    description: 'Upgrade 3D procedural architectural detailing across the city: projecting balconies, ground-floor storefronts, rooftop solar PV & green roofs, and time-of-day lighting.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        showBalconies: { type: Type.BOOLEAN, description: 'Show procedural projecting slab balconies and railings.' },
        showStorefronts: { type: Type.BOOLEAN, description: 'Show ground-floor glazed retail storefronts and awnings.' },
        showRooftopSolar: { type: Type.BOOLEAN, description: 'Deploy rooftop solar PV arrays and green-roof planters.' },
        nightWindowGlow: { type: Type.BOOLEAN, description: 'Enable warm dusk/night interior window illumination.' },
        timeOfDay: { type: Type.NUMBER, description: 'Optional hour of day (6 to 22) to preview architectural lighting.' },
        rationale: { type: Type.STRING, description: 'Short 1-line summary of the architectural enhancement.' }
      },
      required: ['rationale']
    }
  }
];

const clamp = (v, min, max, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};

const pickEnum = (v, allowed, fallback) => {
  const s = String(v ?? '').trim();
  return allowed.includes(s) ? s : fallback;
};

export function sanitizeAgentAction(name, rawArgs = {}) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const rationale = String(args.rationale || '').trim().slice(0, 180) || `Execute ${name}`;

  switch (name) {
    case 'solve_masterplan':
      return {
        tool: 'solve_masterplan',
        title: 'Refine 3D Masterplan',
        rationale,
        params: {
          layoutMode: pickEnum(args.layoutMode, ['grid', 'boulevard', 'radial', 'organic', 'existing'], 'boulevard'),
          primaryZone: pickEnum(args.primaryZone, ['mixed_use', 'wrap_5over1', 'podium_midrise', 'courtyard_res', 'townhomes', 'office_tower', 'retail_plaza', 'civic'], 'mixed_use'),
          targetFloors: Math.round(clamp(args.targetFloors, 2, 18, 6)),
          parkPct: Math.round(clamp(args.parkPct, 5, 45, 22)),
          lotCoveragePct: Math.round(clamp(args.lotCoveragePct, 25, 75, 52)),
          junctionStyle: pickEnum(args.junctionStyle, ['Auto', 'Fillet', 'Roundabout', 'Raised Table'], 'Auto')
        }
      };
    case 'apply_streetmix_corridor':
      return {
        tool: 'apply_streetmix_corridor',
        title: 'Upgrade Complete Street Cross-Section',
        rationale,
        params: {
          scope: pickEnum(args.scope, ['arterial', 'all'], 'arterial'),
          lanes: pickEnum(String(args.lanes ?? '2'), ['1', '2', '4', '6'], '2') * 1,
          bikeLanes: pickEnum(args.bikeLanes, ['none', 'one_side', 'protected_both'], 'protected_both'),
          transit: pickEnum(args.transit, ['none', 'bus_lane', 'center_tram'], 'bus_lane'),
          parkingBays: pickEnum(args.parkingBays, ['none', 'one_side', 'both_sides'], 'one_side'),
          sidewalkWidth: Number(clamp(args.sidewalkWidth, 1.5, 5.5, 3.0).toFixed(1)),
          medianWidth: Number(clamp(args.medianWidth, 0, 4.5, 2.4).toFixed(1)),
          treeVerge: args.treeVerge !== false
        }
      };
    case 'deploy_transit_line':
      return {
        tool: 'deploy_transit_line',
        title: 'Deploy Public Transit & Signal Sync',
        rationale,
        params: {
          mode: pickEnum(args.mode, ['brt', 'tram'], 'tram'),
          enableSignalsSync: args.enableSignalsSync !== false,
          fleetCount: Math.round(clamp(args.fleetCount, 2, 8, 4))
        }
      };
    case 'generate_parking_deck':
      return {
        tool: 'generate_parking_deck',
        title: 'Generate Parametric Parking Facility',
        rationale,
        params: {
          structureType: pickEnum(args.structureType, ['surface', 'garage'], 'garage'),
          levels: Math.round(clamp(args.levels, 1, 6, 3)),
          stallAngleDeg: [45, 60, 90].includes(Number(args.stallAngleDeg)) ? Number(args.stallAngleDeg) : 90,
          evPct: Math.round(clamp(args.evPct, 5, 50, 20)),
          commitToCity: args.commitToCity !== false
        }
      };
    case 'subdivide_block_parcels':
      return {
        tool: 'subdivide_block_parcels',
        title: 'Subdivide Block & Mass Parcels',
        rationale,
        params: {
          minFrontage: Math.round(clamp(args.minFrontage, 12, 32, 18)),
          targetDepth: Math.round(clamp(args.targetDepth, 18, 45, 28)),
          maxFar: Number(clamp(args.maxFar, 0.8, 4.5, 2.4).toFixed(1)),
          maxTaks: Number(clamp(args.maxTaks, 0.25, 0.65, 0.45).toFixed(2)),
          generateMassing: args.generateMassing !== false
        }
      };
    case 'generate_public_park':
      return {
        tool: 'generate_public_park',
        title: 'Create Public Park & Civic Plaza',
        rationale,
        params: {
          treeDensity: Number(clamp(args.treeDensity, 0.6, 2.0, 1.4).toFixed(1)),
          includeAmphitheater: args.includeAmphitheater !== false,
          includeSportsCourt: Boolean(args.includeSportsCourt),
          includeWaterFeature: args.includeWaterFeature !== false,
          commitToCity: args.commitToCity !== false
        }
      };
    case 'run_climate_overlay':
      return {
        tool: 'run_climate_overlay',
        title: 'Run Climate & Urban Analytics Pass',
        rationale,
        params: {
          analysisType: pickEnum(args.analysisType, ['isochrone', 'microclimate', 'stormwater', 'civic'], 'stormwater'),
          bioswaleAdoptionPct: Math.round(clamp(args.bioswaleAdoptionPct, 20, 95, 75)),
          windDirDeg: Math.round(clamp(args.windDirDeg, 0, 359, 315)),
          timeOfDay: args.timeOfDay !== undefined ? Number(clamp(args.timeOfDay, 6, 22, 14).toFixed(1)) : null
        }
      };
    case 'update_architectural_detail':
      return {
        tool: 'update_architectural_detail',
        title: 'Upgrade 3D Architectural Detailing',
        rationale,
        params: {
          showBalconies: args.showBalconies !== false,
          showStorefronts: args.showStorefronts !== false,
          showRooftopSolar: args.showRooftopSolar !== false,
          nightWindowGlow: args.nightWindowGlow !== false,
          timeOfDay: args.timeOfDay !== undefined ? Number(clamp(args.timeOfDay, 6, 22, 14).toFixed(1)) : null
        }
      };
    default:
      return null;
  }
}

function getGenAIClient() {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured on the server.');
    err.statusCode = 503;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

function formatCityContext(citySummary) {
  const safe = citySummary && typeof citySummary === 'object' ? citySummary : {};
  return JSON.stringify({
    location: String(safe.location || 'Active 3D City District').slice(0, 120),
    buildings: Number(safe.buildings || 0),
    blocks: Number(safe.blocks || 0),
    roads: Number(safe.roads || 0),
    trees: Number(safe.trees || 0),
    avgFloors: Number(safe.avgFloors || 0),
    estPopulation: Number(safe.estPopulation || 0),
    estDwellings: Number(safe.estDwellings || 0),
    grossFloorAreaM2: Number(safe.grossFloorAreaM2 || 0),
    greenBlocks: Number(safe.greenBlocks || 0),
    transitActive: Boolean(safe.transitActive),
    transitMode: String(safe.transitMode || 'none'),
    signalsSync: Boolean(safe.signalsSync),
    timeOfDay: Number(safe.timeOfDay ?? 14),
    zoningMaxHeight: Number(safe.zoningMaxHeight ?? 40),
    zoningFar: Number(safe.zoningFar ?? 2.0),
    archDetails: {
      balconies: Boolean(safe.showBalconies),
      storefronts: Boolean(safe.showStorefronts),
      rooftopSolar: Boolean(safe.showRooftopSolar)
    }
  });
}

export async function runSpecialistAgent({ agentId, prompt, citySummary, history = [] }) {
  const agent = SPECIALIST_AGENTS[agentId];
  if (!agent) {
    const err = new Error(`Unknown specialist agent: ${agentId}`);
    err.statusCode = 400;
    throw err;
  }
  const cleanPrompt = String(prompt || '').trim().slice(0, 1500);
  if (!cleanPrompt) {
    const err = new Error('Prompt is required.');
    err.statusCode = 400;
    throw err;
  }

  const ai = getGenAIClient();
  const contextLine = `LIVE 3D CITY METRICS (JSON): ${formatCityContext(citySummary)}`;
  const priorTurns = (Array.isArray(history) ? history : [])
    .slice(-4)
    .map((h) => ({
      role: h?.role === 'model' ? 'model' : 'user',
      parts: [{ text: String(h?.text || '').slice(0, 600) }]
    }))
    .filter((t) => t.parts[0].text.length > 0);

  const contents = [
    ...priorTurns,
    {
      role: 'user',
      parts: [{ text: `${contextLine}\n\nPLANNER BRIEF:\n${cleanPrompt}` }]
    }
  ];

  const response = await ai.models.generateContent({
    model: MODEL_ID,
    contents,
    config: {
      systemInstruction: agent.systemInstruction,
      tools: [{ functionDeclarations: ALL_TOOL_DECLARATIONS }]
    }
  });

  const rawCalls = Array.isArray(response?.functionCalls) ? response.functionCalls : [];
  const actions = [];
  for (let i = 0; i < rawCalls.length; i++) {
    const fc = rawCalls[i];
    const clean = sanitizeAgentAction(fc?.name, fc?.args);
    if (clean) {
      actions.push({
        id: `${agent.id}_${Date.now()}_${i}`,
        agentId: agent.id,
        agentName: agent.name,
        ...clean
      });
    }
  }

  let summary = String(response?.text || '').trim();
  if (!summary && actions.length) {
    summary = actions.map((a) => `${a.title}: ${a.rationale}`).join(' ');
  }
  if (!summary) {
    summary = `${agent.name} completed review of the active 3D scene.`;
  }

  return {
    ok: true,
    agentId: agent.id,
    agentName: agent.name,
    role: agent.role,
    model: MODEL_ID,
    summary,
    actions
  };
}

export async function orchestrateAllAgents({ prompt, citySummary }) {
  const cleanPrompt = String(prompt || '').trim().slice(0, 1500)
    || 'Perform a comprehensive 4-discipline urban review: optimize urban form, zoning yield, multimodal transit, and climate resilience.';

  const ids = ['design', 'zoning', 'mobility', 'climate'];
  const settled = await Promise.allSettled(
    ids.map((agentId) => runSpecialistAgent({ agentId, prompt: cleanPrompt, citySummary }))
  );

  const reports = [];
  const errors = [];
  const allActions = [];

  for (let i = 0; i < ids.length; i++) {
    const res = settled[i];
    if (res.status === 'fulfilled') {
      reports.push(res.value);
      allActions.push(...res.value.actions);
    } else {
      errors.push({
        agentId: ids[i],
        error: String(res.reason?.message || res.reason || 'Agent execution failed')
      });
    }
  }

  if (!reports.length && errors.length) {
    const err = new Error(errors[0].error);
    err.statusCode = errors[0].error.includes('GEMINI_API_KEY') ? 503 : 502;
    throw err;
  }

  return {
    ok: true,
    model: MODEL_ID,
    reports,
    actions: allActions,
    errors
  };
}
