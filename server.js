const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = 3000;

// ---------------------------------------------------------------------------
// Instellingen
// ---------------------------------------------------------------------------
const OLLAMA_URL = 'http://localhost:11434/api/chat';
const OLLAMA_MODEL = 'qwen3:8b';
const NUM_CTX = 8192;             // contextvenster van het model (tokens)
const NUM_PREDICT = 4096;         // max. gegenereerde tokens (thinking telt mee)
const MAX_HISTORY_MESSAGES = 8;   // aantal eerdere chatberichten dat we meesturen
const MAX_POKEMON_IN_CONTEXT = 4; // max. aantal Pokémon-blokken per vraag
const MAX_BOSS_BATTLES = 4;       // max. aantal boss-gevechten tegelijk in context

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// Locaties van de kennisbank
// ---------------------------------------------------------------------------
const regularTrainersPath = path.join(__dirname, 'data', 'trainers', 'emerald-trainers.json');
const gymsPath = path.join(__dirname, 'data', 'trainers', 'emerald-gyms.json');
const leaguePath = path.join(__dirname, 'data', 'trainers', 'emerald-pokemon-league.json');
const bossTrainersPath = path.join(__dirname, 'data', 'trainers', 'emerald-boss-trainers.json');
const rulesPath = path.join(__dirname, 'data', 'rules', 'nuzlocke-rules.json');
const mechanicsPath = path.join(__dirname, 'data', 'mechanics', 'emerald-type-effectiveness.json');
const pokemonPath = path.join(__dirname, 'data', 'pokemon', 'emerald-pokemon.json');
const availabilityPath = path.join(__dirname, 'data', 'pokemon', 'emerald-availability.json');
const movesPath = path.join(__dirname, 'data', 'pokemon', 'emerald-moves.json');
const abilitiesPath = path.join(__dirname, 'data', 'pokemon', 'emerald-abilities.json');
const nationalDexPath = path.join(__dirname, 'data', 'pokemon', 'pokemon-national-dex.json');
const moveDetailsPath = path.join(__dirname, 'data', 'pokemon', 'emerald-move-details.json');
const evYieldsPath = path.join(__dirname, 'data', 'pokemon', 'emerald-ev-yields.json');
const itemsPath = path.join(__dirname, 'data', 'items', 'emerald-items.json');

const runStatePath = path.join(__dirname, 'data', 'run-state.json');

const ALLOWED_EMOTIONS = [
    'neutral',
    'happy',
    'thinking',
    'worried',
    'sad',
    'excited',
    'serious'
];

const DEFAULT_RUN_STATE = {
    game: 'Pokémon Emerald',
    ruleset: 'standard',
    avatar: 'trainer',
    badges: [],
    team: [],       // max 6: { nickname, species, level }
    box: [],        // { nickname, species, level }
    encounters: {}, // { "Route 101": { species, status: "caught" | "missed" } }
    graveyard: [],  // { nickname, species, level, cause, date }
    updatedAt: null
};

function normalizeLocationName(rawLocation) {
    return String(rawLocation || '')
        .trim()
        .replace(/\brt\.?\s*(\d+)\b/gi, 'Route $1')
        .replace(/\broute\s*(\d+)\b/gi, 'Route $1')
        .replace(/\s{2,}/g, ' ');
}

function findExistingEncounterKey(encounters, rawLocation) {
    const normalizedTarget = normalizeText(normalizeLocationName(rawLocation));
    if (!normalizedTarget) return null;
    return Object.keys(encounters).find(
        k => normalizeText(normalizeLocationName(k)) === normalizedTarget
    ) || null;
}

function findMentionedOccupiedLocation(userMessage, encounters) {
    const normMsg = normalizeText(normalizeLocationName(userMessage));
    if (!normMsg) return null;
    return Object.keys(encounters).find(k => {
        const normKey = normalizeText(normalizeLocationName(k));
        return normKey && new RegExp(`\\b${escapeRegExp(normKey)}\\b`).test(normMsg);
    }) || null;
}

function loadRunState() {
    try {
        if (!fs.existsSync(runStatePath)) {
            return structuredClone(DEFAULT_RUN_STATE);
        }
        const saved = JSON.parse(fs.readFileSync(runStatePath, 'utf8'));
        const cleanBadges = Array.isArray(saved.badges)
            ? saved.badges.filter(b =>
                VALID_HOENN_BADGES.some(valid => normalizeText(valid) === normalizeText(b || ''))
            )
            : [];

        return {
            ...structuredClone(DEFAULT_RUN_STATE),
            ...saved,
            badges: cleanBadges,
            team: Array.isArray(saved.team) ? saved.team.map(p => ({ moves: [], ...p })) : [],
            box: Array.isArray(saved.box) ? saved.box.map(p => ({ moves: [], ...p })) : [],
            encounters: saved.encounters && typeof saved.encounters === 'object' ? saved.encounters : {},
            graveyard: Array.isArray(saved.graveyard) ? saved.graveyard : []
        };
    } catch (error) {
        console.error('Fout bij het laden van run-state.json:', error.message);
        return structuredClone(DEFAULT_RUN_STATE);
    }
}

function saveRunState(state) {
    try {
        fs.mkdirSync(path.dirname(runStatePath), { recursive: true });
        state.updatedAt = new Date().toISOString();
        fs.writeFileSync(runStatePath, JSON.stringify(state, null, 2), 'utf8');
    } catch (error) {
        console.error('Fout bij het opslaan van run-state.json:', error.message);
    }
}

const VALID_HOENN_BADGES = [
    'Stone Badge',
    'Knuckle Badge',
    'Dynamo Badge',
    'Heat Badge',
    'Balance Badge',
    'Feather Badge',
    'Mind Badge',
    'Rain Badge'
];
function applyRunUpdates(state, updates = {}, userMessage = '') {
    if (!updates || typeof updates !== 'object') return state;

    const PLACEHOLDER_NICKNAMES = new Set([
        'to be named',
        'unnamed',
        'no nickname',
        'none',
        'n/a',
        'unknown',
        'tbd'
    ]);

    let blockedEncounterInfo = null;

    const normUserMsg = normalizeText(userMessage);
    const isCatchQuestion =
        (userMessage.includes('?') || /\b(?:should|can|could|do|would)\s+i\s+catch\b/.test(normUserMsg)) &&
        !/\bcaught\b/.test(normUserMsg);

    const isQuestionMessage =
        userMessage.includes('?') ||
        /^\s*(?:how|what|which|should|can|could|where|when|why)\b/.test(normUserMsg);

    const isMissedWildEncounter =
        /\b(?:fled|flee|ran away|escaped|got away|knocked out|ko'?d|killed|missed|failed)\b/.test(normUserMsg) &&
        !/\bcaught\b/.test(normUserMsg);

    const hasCatchOrEncounterIntent =
        /\b(?:caught|catch|encounter|starter)\b/.test(normUserMsg);

    const normMsgForMoves = normMoveName(userMessage);
    const mentionsMoveNames = emeraldMoveDetails.moves.some(m =>
        new RegExp(`\\b${escapeRegExp(normMoveName(m.name))}\\b`).test(normMsgForMoves)
    );
    const isMovesMessage = mentionsMoveNames && !hasCatchOrEncounterIntent;

    const occupiedLocationInMessage = findMentionedOccupiedLocation(userMessage, state.encounters);
    let blockedDuplicateRoute = false;

    if (updates.ruleset === 'hardcore' || updates.ruleset === 'standard') {
        state.ruleset = updates.ruleset;
    }

    const incomingDeaths = Array.isArray(updates.deaths) ? updates.deaths : [];
    const deathCausesText = normalizeText(
        incomingDeaths.map(d => `${d?.cause || ''} ${d?.killer || ''}`).join(' ')
    );

    const incomingEvolutions = Array.isArray(updates.evolutions) ? updates.evolutions : [];
    const evolvedToSet = new Set(
        incomingEvolutions
            .map(e => {
                if (!e?.to_species) return '';
                const dex = findPokemonEntryByName(e.to_species);
                return normalizeText(dex ? dex.name : e.to_species);
            })
            .filter(Boolean)
    );
    const isEvolutionMessage = /\bevolv(?:ed|es|ing)\b/.test(normUserMsg);

    // 1. Nieuwe vangsten & starters verwerken (nooit bij een vraag, gemiste encounter of al bezette route)
    if (Array.isArray(updates.catches) && !isCatchQuestion && !isMissedWildEncounter && !isMovesMessage) {
        for (const item of updates.catches) {
            if (!item?.species) continue;

            const dexEntry = findPokemonEntryByName(item.species);
            const species = dexEntry ? dexEntry.name : String(item.species).trim();
            const normSpecies = normalizeText(species);

            if (incomingDeaths.length > 0 && deathCausesText.includes(normSpecies)) {
                continue;
            }

            if (evolvedToSet.has(normSpecies) || (isEvolutionMessage && !/\bcaught\b/.test(normUserMsg))) {
                continue;
            }

            if (normUserMsg && !normUserMsg.includes(normSpecies)) {
                continue;
            }

            const rawLocation = item.location ? normalizeLocationName(item.location) : null;

            // Als de speler een route noemt die al in encounters staat (caught OF missed), blokkeer direct
            if (!rawLocation && occupiedLocationInMessage) {
                blockedDuplicateRoute = true;
                blockedEncounterInfo = {
                    location: occupiedLocationInMessage,
                    ...state.encounters[occupiedLocationInMessage]
                };
                continue;
            }

            if (rawLocation) {
                const existingKey = findExistingEncounterKey(state.encounters, rawLocation);

                // Nuzlocke-regel: 1 encounter per locatie — nooit overschrijven of toevoegen!
                if (existingKey) {
                    blockedDuplicateRoute = true;
                    blockedEncounterInfo = {
                        location: existingKey,
                        ...state.encounters[existingKey]
                    };
                    continue;
                }

                state.encounters[rawLocation] = { species, status: 'caught' };
            }

            const rawNickname = item.nickname || item.name;
            const trimmedNick = rawNickname ? String(rawNickname).trim() : '';
            const nickname = trimmedNick && !PLACEHOLDER_NICKNAMES.has(normalizeText(trimmedNick))
                ? trimmedNick
                : species;
            const level = Number(item.level) || 5;
            const allOwned = [...state.team, ...state.box];

            const unnicknamedSameSpecies = allOwned.find(
                p => normalizeText(p.species) === normSpecies &&
                    normalizeText(p.nickname) === normalizeText(p.species)
            );

            if (unnicknamedSameSpecies) {
                if (normalizeText(nickname) !== normSpecies) {
                    unnicknamedSameSpecies.nickname = nickname;
                }
                continue;
            }

            const alreadyOwned = allOwned.some(
                p => normalizeText(p.nickname) === normalizeText(nickname) &&
                    normalizeText(p.species) === normSpecies
            );

            if (!alreadyOwned) {
                const entry = { nickname, species, level };
                if (state.team.length < 6 && item.destination !== 'box') {
                    state.team.push(entry);
                } else {
                    state.box.push(entry);
                }
            }
        }
    }

    // 2. Gemiste encounters verwerken
    if (Array.isArray(updates.missed_encounters) && !isCatchQuestion && isMissedWildEncounter) {
        for (const item of updates.missed_encounters) {
            if (!item?.location) continue;
            const cleanLocation = normalizeLocationName(item.location);
            const existingKey = findExistingEncounterKey(state.encounters, cleanLocation);

            if (existingKey) {
                continue;
            }

            state.encounters[cleanLocation] = {
                species: item.species ? String(item.species).trim() : 'Unknown',
                status: 'missed'
            };
        }
    }

    // 3. Evoluties bijwerken (vóór nicknames en level_ups)
    for (const evo of incomingEvolutions) {
        if (!evo?.to_species) continue;
        const dexEntry = findPokemonEntryByName(evo.to_species);
        const newSpecies = dexEntry ? dexEntry.name : String(evo.to_species).trim();
        const normNewSpecies = normalizeText(newSpecies);

        if (normUserMsg && !normUserMsg.includes(normNewSpecies)) {
            continue;
        }

        const rawFrom = evo.from_species || dexEntry?.evolution?.from || '';
        const normFrom = normalizeText(rawFrom);
        const targetNick = normalizeText(evo.nickname || evo.name || '');

        const list = [...state.team, ...state.box];
        const found = list.find(p =>
            (targetNick && normalizeText(p.nickname) === targetNick) ||
            (normFrom && normalizeText(p.species) === normFrom) ||
            normalizeText(p.species) === normNewSpecies
        );

        if (found) {
            const hadDefaultNickname = normalizeText(found.nickname) === normalizeText(found.species);
            found.species = newSpecies;
            if (hadDefaultNickname) {
                found.nickname = newSpecies;
            }
            if (evo.level) {
                found.level = Number(evo.level);
            }
        }
    }

    // 4. Nicknames achteraf bijwerken (altijd eerst op species matchen zodat dezelfde old_nickname niet de verkeerde pakt)
    if (Array.isArray(updates.nicknames)) {
        const hasNamingIntent = /\b(?:nickname|nicknamed|called|name\s+(?:it|him|her)|rename)\b/.test(normUserMsg);
        const mentionedInMsg = findPokemon(userMessage);

        for (const item of updates.nicknames) {
            const newNickname = String(item?.nickname || item?.name || '').trim();
            if (!newNickname || PLACEHOLDER_NICKNAMES.has(normalizeText(newNickname))) continue;

            const allOwned = [...state.team, ...state.box];
            const nicknameAlreadyTaken = allOwned.some(
                p => normalizeText(p.nickname) === normalizeText(newNickname)
            );
            if (nicknameAlreadyTaken) continue;

            // Bepaal doel-species uit JSON-update óf uit het bericht van de speler zelf
            const rawTargetSpecies = item.species
                ? String(item.species).trim()
                : (mentionedInMsg.length === 1 ? mentionedInMsg[0].name : '');
            const dexTarget = rawTargetSpecies ? findPokemonEntryByName(rawTargetSpecies) : null;
            const normTargetSpecies = normalizeText(dexTarget ? dexTarget.name : rawTargetSpecies);
            const oldName = normalizeText(item.old_nickname || '');

            let found = null;

            if (normTargetSpecies) {
                // 1) Exacte match op zowel species als oude nickname
                if (oldName) {
                    found = allOwned.find(
                        p => normalizeText(p.species) === normTargetSpecies &&
                            normalizeText(p.nickname) === oldName
                    );
                }
                // 2) Match op species (nooit terugvallen op een Pokémon van een andere soort!)
                if (!found) {
                    found = allOwned.find(
                        p => normalizeText(p.species) === normTargetSpecies
                    );
                }
            } else {
                // Geen species bekend: zoek op oude nickname of op de laatst gevangen naamloze Pokémon
                if (oldName) {
                    found = allOwned.find(p => normalizeText(p.nickname) === oldName);
                }
                if (!found && hasNamingIntent) {
                    found = [...allOwned].reverse().find(
                        p => normalizeText(p.nickname) === normalizeText(p.species)
                    );
                }
            }

            if (found) {
                found.nickname = newNickname;
            }
        }
    }

    // 5. Level-ups & ontbrekende teamleden bij team-updates bijwerken (nooit bij vangst- of duplicaat-routeberichten)
    if (Array.isArray(updates.level_ups)) {
        for (const lvl of updates.level_ups) {
            if (!lvl?.level) continue;
            if (isQuestionMessage || !new RegExp(`\\b${Number(lvl.level)}\\b`).test(normUserMsg)) continue;
            const rawSpecies = lvl.species ? String(lvl.species).trim() : '';
            const dexEntry = rawSpecies ? findPokemonEntryByName(rawSpecies) : null;
            const cleanSpecies = dexEntry ? dexEntry.name : rawSpecies;
            const normCleanSpecies = normalizeText(cleanSpecies);
            const targetName = normalizeText(lvl.nickname || lvl.name || cleanSpecies || '');

            const list = [...state.team, ...state.box];
            const found = list.find(
                p => (normCleanSpecies && normalizeText(p.species) === normCleanSpecies) ||
                    (targetName && normalizeText(p.nickname) === targetName)
            );

            if (found) {
                found.level = Number(lvl.level);
            } else if (
                cleanSpecies &&
                !blockedDuplicateRoute &&
                !occupiedLocationInMessage &&
                !hasCatchOrEncounterIntent &&
                !isCatchQuestion &&
                !isMissedWildEncounter &&
                !isEvolutionMessage &&
                !evolvedToSet.has(normCleanSpecies) &&
                normUserMsg.includes(normCleanSpecies)
            ) {
                const nickname = lvl.nickname ? String(lvl.nickname).trim() : cleanSpecies;
                const entry = { nickname, species: cleanSpecies, level: Number(lvl.level) };
                if (state.team.length < 6) state.team.push(entry);
                else state.box.push(entry);
            }
        }
    }

    // 6. Overleden Pokémon verplaatsen naar graveyard
    for (const death of incomingDeaths) {
        const targetNick = normalizeText(death?.nickname || death?.name || '');
        const targetSpecies = normalizeText(death?.species || '');
        const target = targetNick || targetSpecies;
        if (!target) continue;

        const teamIndex = state.team.findIndex(
            p => (targetNick && normalizeText(p.nickname) === targetNick) ||
                (!targetNick && targetSpecies && normalizeText(p.species) === targetSpecies) ||
                normalizeText(p.nickname) === target ||
                normalizeText(p.species) === target
        );

        if (teamIndex !== -1) {
            const [fallen] = state.team.splice(teamIndex, 1);
            state.graveyard.push({
                ...fallen,
                cause: death.cause ? String(death.cause).trim() : 'Fainted in battle',
                date: new Date().toISOString()
            });
            continue;
        }

        const boxIndex = state.box.findIndex(
            p => normalizeText(p.nickname) === target || normalizeText(p.species) === target
        );

        if (boxIndex !== -1) {
            const [fallen] = state.box.splice(boxIndex, 1);
            state.graveyard.push({
                ...fallen,
                cause: death.cause ? String(death.cause).trim() : 'Fainted in battle',
                date: new Date().toISOString()
            });
        }
    }

    // 7. Alleen officiële Hoenn Gym Badges, en alleen als de speler zegt dat hij ze verdiend heeft
    if (Array.isArray(updates.badges) && !isQuestionMessage) {
        const earnedVerb = /\b(?:beat|beaten|defeated|won|earned|got|received|obtained|finally|verslagen|gewonnen|gekregen)\b/.test(normUserMsg);
        const futureTalk = /\b(?:before|going to|gonna|want to|about to|will|plan|planning|need to|should)\b/.test(normUserMsg);

        for (const badge of updates.badges) {
            const matchedBadge = VALID_HOENN_BADGES.find(
                valid => normalizeText(valid) === normalizeText(badge || '')
            );
            if (!matchedBadge || state.badges.includes(matchedBadge)) continue;

            const gym = emeraldGyms.gyms.find(
                g => normalizeText(g.badge || '') === normalizeText(matchedBadge)
            );
            const leaderNames = gym
                ? normalizeText(gym.leader).split(/\s*&\s*/)
                : [];
            const mentionsBadgeOrLeader =
                normUserMsg.includes(normalizeText(matchedBadge)) ||
                leaderNames.some(n => n && new RegExp(`\\b${escapeRegExp(n)}\\b`).test(normUserMsg));

            if (earnedVerb && !futureTalk && mentionsBadgeOrLeader) {
                state.badges.push(matchedBadge);
            }
        }
    }
    // 8. Bekende moves van eigen Pokémon: alleen als de speler ze zelf noemt, nooit bij een vraag
    if (Array.isArray(updates.moves_updates) && !isQuestionMessage) {
        const normMsgMoves = normMoveName(userMessage);
        const isLearnMessage = /\b(?:learned|learnt|taught|now knows?)\b/.test(normUserMsg);

        for (const item of updates.moves_updates) {
            const target = normalizeText(item?.nickname || item?.species || '');
            if (!target) continue;

            const pokemon = [...state.team, ...state.box].find(
                p => normalizeText(p.nickname) === target || normalizeText(p.species) === target
            );
            if (!pokemon) continue;

            // De Pokémon moet in het bericht van de speler staan
            if (!normUserMsg.includes(normalizeText(pokemon.nickname)) &&
                !normUserMsg.includes(normalizeText(pokemon.species))) continue;

            // Alleen echte Gen III moves die letterlijk in het bericht staan
            const verified = [];
            for (const rawMove of Array.isArray(item.moves) ? item.moves : []) {
                const detail = findMoveDetail(rawMove);
                if (!detail) continue;
                const inMessage = new RegExp(`\\b${escapeRegExp(normMoveName(detail.name))}\\b`).test(normMsgMoves);
                if (inMessage && !verified.includes(detail.name)) verified.push(detail.name);
            }
            if (verified.length === 0) continue;

            // "learned X" voegt toe, een complete lijst vervangt de oude
            const merged = [...(pokemon.moves || []).filter(m => !verified.includes(m)), ...verified];
            pokemon.moves = (isLearnMessage ? merged : verified).slice(-4);
        }
    }
    state._blockedEncounter = blockedEncounterInfo;
    return state;
}

function formatRunStateForPrompt(state) {
    const fmtMember = p =>
        `- ${p.nickname} (${p.species}, Lv.${p.level}) | Known moves: ${(p.moves || []).length > 0 ? p.moves.join(', ') : 'NOT RECORDED'}`;

    const teamText = state.team.length > 0
        ? state.team.map(fmtMember).join('\n')
        : '- No active team members recorded yet.';

    const boxText = state.box.length > 0
        ? state.box.map(fmtMember).join('\n')
        : '- Empty';

    const graveyardText = state.graveyard.length > 0
        ? state.graveyard.map(p => `- ${p.nickname} (${p.species}${p.level ? `, Lv.${p.level}` : ''}) — Cause: ${p.cause}`).join('\n')
        : '- None (0 deaths so far)';

    const encounterEntries = Object.entries(state.encounters);
    const encountersText = encounterEntries.length > 0
        ? encounterEntries
            .map(([loc, info]) => `- ${loc}: ${info.species} (${info.status})`)
            .join('\n')
        : '- No route encounters logged yet.';

    return `PLAYER NUZLOCKE RUN STATE (Persistent Save):
- Game: ${state.game}
- Ruleset: ${state.ruleset}
- Badges (${state.badges.length}/8): ${state.badges.length > 0 ? state.badges.join(', ') : 'None yet'}

ACTIVE PARTY (${state.team.length}/6):
${teamText}

PC BOX:
${boxText}

GRAVEYARD (PERMANENTLY DEAD - NEVER RECOMMEND THESE POKEMON):
${graveyardText}

LOGGED ROUTE ENCOUNTERS (1 per location — both "caught" and "missed" lock that location):
${encountersText}`;
}
// Leest een JSON-bestand. Bij een fout krijg je de fallback terug en een duidelijke melding,
// zodat één kapot bestand niet de hele kennisbank onderuit haalt.
function loadJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) {
            console.warn(`Bestand niet gevonden: ${filePath}`);
            return fallback;
        }
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
        console.error(`Fout bij het inladen van ${filePath}:`, error.message);
        return fallback;
    }
}

// ---------------------------------------------------------------------------
// Kennisbankgegevens inladen
// ---------------------------------------------------------------------------
const emeraldRegularTrainers = loadJson(regularTrainersPath, { trainers: [] });
const emeraldGyms = loadJson(gymsPath, { gyms: [] });
const emeraldLeague = loadJson(leaguePath, { elite_four: [], champion: null });
const emeraldBossTrainers = loadJson(bossTrainersPath, { boss_trainers: [] });
const nuzlockeRules = loadJson(rulesPath, { rules: [] });
const emeraldMechanics = loadJson(mechanicsPath, {
    stabMultiplier: 1.5,
    typeEffectiveness: {},
    damageCategories: { Physical: [], Special: [] },
    natures: {},
    statStages: {},
    statusConditions: {},
    moveEffects: {},
    abilityModifiers: { typeDefense: {}, statAndDamage: {} }
});
const emeraldPokemon = loadJson(pokemonPath, { pokemon: [], unobtainable_in_emerald: [] });
const emeraldAvailability = loadJson(availabilityPath, { availability: [] });
const emeraldMoves = loadJson(movesPath, { move_learnsets: [] });
const emeraldAbilities = loadJson(abilitiesPath, { abilities: [] });
const nationalDex = loadJson(nationalDexPath, { pokemon: [] });
const emeraldMoveDetails = loadJson(moveDetailsPath, { moves: [] });
const emeraldEvYields = loadJson(evYieldsPath, { iv_ev_rules: {}, pokemon: [] });
const emeraldItems = loadJson(itemsPath, { items: [] });

// Zorg dat verwachte lijsten altijd bestaan
emeraldRegularTrainers.trainers = emeraldRegularTrainers.trainers || [];
emeraldRegularTrainers.trainers = emeraldRegularTrainers.trainers.filter(
    trainer => !JSON.stringify(trainer).includes('{pkmn}')
);
emeraldGyms.gyms = emeraldGyms.gyms || [];
emeraldLeague.elite_four = emeraldLeague.elite_four || [];
emeraldBossTrainers.boss_trainers = (emeraldBossTrainers.boss_trainers || []).filter(
    trainer => !String(trainer.key || '').endsWith('_PLACEHOLDER') && trainer.key !== 'MATTHEW'
);
nuzlockeRules.rules = nuzlockeRules.rules || [];
emeraldMechanics.typeEffectiveness = emeraldMechanics.typeEffectiveness || {};
emeraldMechanics.natures = emeraldMechanics.natures || {};
emeraldMechanics.statStages = emeraldMechanics.statStages || {};
emeraldMechanics.statusConditions = emeraldMechanics.statusConditions || {};
emeraldMechanics.moveEffects = emeraldMechanics.moveEffects || {};
emeraldMechanics.abilityModifiers = emeraldMechanics.abilityModifiers || { typeDefense: {}, statAndDamage: {} };
emeraldPokemon.pokemon = emeraldPokemon.pokemon || [];
emeraldPokemon.unobtainable_in_emerald = emeraldPokemon.unobtainable_in_emerald || [];
emeraldAvailability.availability = emeraldAvailability.availability || [];
emeraldMoves.move_learnsets = emeraldMoves.move_learnsets || [];
emeraldAbilities.abilities = emeraldAbilities.abilities || [];
nationalDex.pokemon = nationalDex.pokemon || [];
emeraldMoveDetails.moves = emeraldMoveDetails.moves || [];
emeraldEvYields.pokemon = emeraldEvYields.pokemon || [];
emeraldItems.items = emeraldItems.items || [];

console.log('Kennisbank ingeladen:');
console.log(`- ${emeraldRegularTrainers.trainers.length} reguliere trainers`);
console.log(`- ${emeraldGyms.gyms.length} Gym Leaders`);
console.log(`- ${emeraldLeague.elite_four.length} Elite Four-leden`);
console.log(
    emeraldLeague.champion
        ? `- Champion: ${emeraldLeague.champion.name}`
        : '- Geen Champion gevonden'
);
console.log(`- ${emeraldBossTrainers.boss_trainers.length} Boss Battles`);
console.log(`- ${nuzlockeRules.rules.length} Nuzlocke-regels`);
console.log(`- ${Object.keys(emeraldMechanics.typeEffectiveness).length} aanvallende types`);
console.log(`- ${emeraldPokemon.pokemon.length} verkrijgbare Emerald-Pokémon`);
console.log(`- ${emeraldPokemon.unobtainable_in_emerald.length} niet-verkrijgbare Gen III-soorten`);
console.log(`- ${emeraldAvailability.availability.length} beschikbaarheidsvermeldingen`);
console.log(`- ${emeraldMoves.move_learnsets.length} learnset-records`);
console.log(`- ${emeraldAbilities.abilities.length} Abilities`);

// ---------------------------------------------------------------------------
// Hulpfuncties voor tekst
// ---------------------------------------------------------------------------

// Kleine letters en zonder accenten (Pokémon -> pokemon)
function normalizeText(text) {
    return String(text)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Move-namen vergelijken zonder streepjes/hoofdletters ("Double-Edge" = "double edge")
function normMoveName(text) {
    return normalizeText(text).replace(/['-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function findMoveDetail(rawName) {
    const key = normMoveName(rawName);
    if (!key) return null;
    return emeraldMoveDetails.moves.find(m => normMoveName(m.name) === key) || null;
}

// ---------------------------------------------------------------------------
// Type-effectiviteit & Ability-modifiers (Generation III)
// ---------------------------------------------------------------------------
const EXTRA_GEN3_POKEMON_DATA = {
    meditite: {
        types: ['Fighting', 'Psychic'],
        abilities: ['Pure Power'],
        base_stats: { hp: 30, attack: 40, defense: 55, special_attack: 40, special_defense: 55, speed: 60 }
    },
    lunatone: {
        types: ['Rock', 'Psychic'],
        abilities: ['Levitate'],
        base_stats: { hp: 70, attack: 55, defense: 65, special_attack: 95, special_defense: 85, speed: 70 }
    },
    roselia: {
        types: ['Grass', 'Poison'],
        abilities: ['Natural Cure', 'Poison Point'],
        base_stats: { hp: 50, attack: 60, defense: 45, special_attack: 100, special_defense: 80, speed: 65 }
    },
    zangoose: {
        types: ['Normal'],
        abilities: ['Immunity'],
        base_stats: { hp: 73, attack: 115, defense: 60, special_attack: 60, special_defense: 60, speed: 90 }
    },
    medicham: {
        types: ['Fighting', 'Psychic'],
        abilities: ['Pure Power'],
        base_stats: { hp: 60, attack: 60, defense: 75, special_attack: 60, special_defense: 75, speed: 80 }
    },
    surskit: {
        types: ['Bug', 'Water'],
        abilities: ['Swift Swim'],
        base_stats: { hp: 40, attack: 30, defense: 32, special_attack: 50, special_defense: 52, speed: 65 }
    },
    masquerain: {
        types: ['Bug', 'Flying'],
        abilities: ['Intimidate'],
        base_stats: { hp: 70, attack: 60, defense: 62, special_attack: 80, special_defense: 82, speed: 60 }
    }
};

function findPokemonEntryByName(pokemonName) {
    const key = normalizeText(pokemonName);
    const found = emeraldPokemon.pokemon.find(
        entry => normalizeText(entry.name) === key
    );

    if (found) return found;

    const extra = EXTRA_GEN3_POKEMON_DATA[key];
    if (extra) {
        return {
            name: pokemonName,
            types: extra.types,
            abilities: extra.abilities,
            base_stats: extra.base_stats
        };
    }

    return null;
}

function getEvolutionRoot(speciesName) {
    let entry = findPokemonEntryByName(speciesName);
    let rootName = entry ? entry.name : String(speciesName);
    const seen = new Set();

    while (entry?.evolution?.from && !seen.has(entry.name)) {
        seen.add(entry.name);
        rootName = entry.evolution.from;
        entry = findPokemonEntryByName(entry.evolution.from);
    }

    return normalizeText(rootName);
}

function getCaughtFamilies(state) {
    const families = new Map();
    const add = (species, where) => {
        if (!species) return;
        const root = getEvolutionRoot(species);
        if (!families.has(root)) families.set(root, { species, where });
    };

    Object.entries(state.encounters || {}).forEach(([location, info]) => {
        if (info?.status === 'caught') {
            add(info.species, location === 'Starter' ? 'as our starter' : `on ${location}`);
        }
    });
    [...state.team, ...state.box, ...state.graveyard].forEach(p => add(p.species, 'in our run'));

    return families;
}

function answerCatchQuestion(userMessage, state) {
    const normalized = normalizeText(userMessage);
    const asksCatch =
        /\b(?:should|can|could|may|do|would)\s+i\s+(?:catch|capture)\b/.test(normalized) ||
        (userMessage.includes('?') && /\bcatch\b/.test(normalized));

    if (!asksCatch || /\bcaught\b/.test(normalized)) return null;

    // 1) Route is al gebruikt
    const lockedKey = findMentionedOccupiedLocation(userMessage, state.encounters);
    if (lockedKey) {
        const info = state.encounters[lockedKey];
        return {
            reply: `Hold on! Under Nuzlocke rules, we already had our encounter on ${lockedKey} (${info.species}, ${info.status}), so we cannot catch another Pokémon there.`,
            emotion: 'worried'
        };
    }

    // 2) Dupe: soort of evolutielijn al gevangen
    const mentioned = findPokemon(userMessage)[0];
    if (!mentioned) return null;

    const owned = getCaughtFamilies(state).get(getEvolutionRoot(mentioned.name));
    if (!owned) return null;

    const routeMatch = normalizeLocationName(userMessage).match(/\bRoute \d+\b/);
    const routeText = routeMatch ? ` on ${routeMatch[0]}` : '';

    return {
        reply: `Good news: under the Dupes Clause this ${mentioned.name} does not count as our encounter${routeText}, because we already caught ${owned.species} ${owned.where}. Skip it and keep looking for a different Pokémon.`,
        emotion: 'happy'
    };
}

function resolvePokemonTypes(pokemonName, explicitTypes) {
    if (Array.isArray(explicitTypes) && explicitTypes.length > 0) {
        return explicitTypes;
    }

    const entry = findPokemonEntryByName(pokemonName);
    return entry?.types || [];
}

function resolvePokemonAbilities(pokemonName) {
    const entry = findPokemonEntryByName(pokemonName);
    return entry?.abilities || [];
}

function getTypeMultiplier(attackingType, defendingTypes, guaranteedAbility = null) {
    const chart = emeraldMechanics.typeEffectiveness;

    let multiplier = defendingTypes.reduce((acc, defendingType) => {
        const effectiveness = chart[attackingType]?.[defendingType] ?? 1;
        return acc * effectiveness;
    }, 1);

    if (guaranteedAbility) {
        const typeDefMods = emeraldMechanics.abilityModifiers?.typeDefense?.[guaranteedAbility];
        if (typeDefMods) {
            if (typeDefMods.onlySuperEffective) {
                if (multiplier <= 1) multiplier = 0;
            } else if (typeDefMods[attackingType] !== undefined) {
                multiplier *= typeDefMods[attackingType];
            }
        }
    }

    return multiplier;
}

// Compacte samenvatting: zwaktes, weerstanden, immuniteiten + ability-modifiers
function summarizeTypeMatchups(defendingTypes, abilities = []) {
    const attackTypes = Object.keys(emeraldMechanics.typeEffectiveness);

    if (attackTypes.length === 0) {
        return 'Type chart not loaded; no verified type matchups available.';
    }

    const typeDefMap = emeraldMechanics.abilityModifiers?.typeDefense || {};
    const validAbilities = (abilities || []).filter(Boolean);

    // Als een Pokémon maar 1 mogelijke ability heeft, is die gegarandeerd actief
    const guaranteedAbility =
        validAbilities.length === 1 && typeDefMap[validAbilities[0]]
            ? validAbilities[0]
            : null;

    const weak = [];
    const resists = [];
    const immune = [];

    attackTypes.forEach(attackingType => {
        const baseMult = getTypeMultiplier(attackingType, defendingTypes, null);
        const effMult = getTypeMultiplier(attackingType, defendingTypes, guaranteedAbility);
        const abilityTag = guaranteedAbility && effMult !== baseMult ? ` (${guaranteedAbility})` : '';

        if (effMult === 0) {
            immune.push(`${attackingType}${abilityTag}`);
        } else if (effMult > 1) {
            weak.push({ type: attackingType, multiplier: effMult, tag: abilityTag });
        } else if (effMult < 1) {
            resists.push({ type: attackingType, multiplier: effMult, tag: abilityTag });
        }
    });

    weak.sort((a, b) => b.multiplier - a.multiplier);
    resists.sort((a, b) => a.multiplier - b.multiplier);

    const format = list =>
        list.length > 0
            ? list.map(item => `${item.type} ${item.multiplier}x${item.tag}`).join(', ')
            : 'none';

    let summary = `Weak to: ${format(weak)}. Resists: ${format(resists)}. Immune to: ${immune.length > 0 ? immune.join(', ') : 'none'}.`;

    // Als er meerdere abilities mogelijk zijn (bijv. Hariyama: Thick Fat / Guts), vermeld de voorwaardelijke modifier
    if (!guaranteedAbility && validAbilities.length > 1) {
        const conditionalNotes = [];
        validAbilities.forEach(abilityName => {
            const mods = typeDefMap[abilityName];
            if (!mods) return;

            if (mods.onlySuperEffective) {
                conditionalNotes.push(`If ${abilityName}: immune to all non-super-effective attacks`);
                return;
            }

            const changes = Object.entries(mods).map(([atkType, modFactor]) => {
                const base = getTypeMultiplier(atkType, defendingTypes, null);
                return `${atkType} ${base * modFactor}x`;
            });

            if (changes.length > 0) {
                conditionalNotes.push(`If ${abilityName}: ${changes.join(', ')}`);
            }
        });

        if (conditionalNotes.length > 0) {
            summary += ` Ability modifier note: ${conditionalNotes.join('; ')}.`;
        }
    }

    return summary;
}

function describeMatchups(name, types, abilities = []) {
    if (!types || types.length === 0) {
        return `${name}: no verified type data available.`;
    }

    return `${name} (${types.join('/')}): ${summarizeTypeMatchups(types, abilities)}`;
}

// Matchups voor een heel team; identieke Pokémon (zelfde soort en type) maar één keer
function buildTeamMatchupsText(team) {
    const seen = new Set();
    const lines = [];

    (team || []).forEach(member => {
        const types = resolvePokemonTypes(member.pokemon, member.type);
        const abilities = resolvePokemonAbilities(member.pokemon);
        const key = `${member.pokemon}|${types.join('/')}`;

        if (seen.has(key)) return;
        seen.add(key);

        lines.push(`- ${describeMatchups(member.pokemon, types, abilities)}`);
    });

    return lines.join('\n');
}
function describeKnownMoves(member, opponents = [], guaranteedFn = () => null) {
    const known = (member.moves || []).map(findMoveDetail).filter(Boolean);
    if (known.length === 0) {
        return 'Known moves: NOT RECORDED (do not name any move for this Pokemon)';
    }

    const list = known
        .map(m => `${m.name} (${m.type}${m.power ? `, power ${m.power}` : ', status move'})`)
        .join(', ');

    const effective = [];
    known.filter(m => m.power).forEach(m => {
        opponents.forEach(opp => {
            const mult = getTypeMultiplier(m.type, opp.types, guaranteedFn(opp.abilities));
            if (mult >= 2) effective.push(`${m.name} vs ${opp.pokemon} (${mult}x)`);
        });
    });

    return `Known moves: ${list}${effective.length > 0 ? ` | Super effective: ${effective.join(', ')}` : ''}`;
}

const TYPE_BLOCKED_STATUS_MOVES = new Set([
    'thunder wave', // Electric -> geblokkeerd door Ground-types
    'glare',        // Normal -> in Gen II & Gen III geblokkeerd door Ghost-types (pas vanaf Gen IV niet meer)
    'toxic',        // Poison -> geblokkeerd door Steel-types
    'poisonpowder', // Poison -> geblokkeerd door Steel-types
    'poison powder',
    'poison gas'    // Poison -> geblokkeerd door Steel-types
]);

function describeImmuneOpponentMoves(types, guaranteedAbility, opponents) {
    const immune = [];
    opponents.forEach(opp => {
        (opp.moves || []).forEach(moveName => {
            const detail = findMoveDetail(moveName);
            if (!detail || !detail.type) return;
            const blockedByType = detail.power || TYPE_BLOCKED_STATUS_MOVES.has(normMoveName(detail.name));
            if (!blockedByType) return;
            if (getTypeMultiplier(detail.type, types, guaranteedAbility) === 0) {
                const label = `${detail.name} (${opp.pokemon})`;
                if (!immune.includes(label)) immune.push(label);
            }
        });
    });
    return immune;
}

function describeThreateningOpponentMoves(types, guaranteedAbility, opponents) {
    const threats = [];
    opponents.forEach(opp => {
        (opp.moves || []).forEach(moveName => {
            const detail = findMoveDetail(moveName);
            if (!detail || !detail.type) return;

            const mult = getTypeMultiplier(detail.type, types, guaranteedAbility);
            if (mult === 0) return; // Immuun -> nooit een dreiging

            const normName = normMoveName(detail.name);
            const isHighPower = (detail.power || 0) >= 80;
            const isSuperEffective = (detail.power || 0) > 0 && mult >= 2;
            const isDangerousStatus = [
                'thunder wave', 'supersonic', 'confuse ray', 'swagger',
                'toxic', 'hypnosis', 'sleep powder', 'spore', 'glare', 'will o wisp'
            ].includes(normName);

            if (isSuperEffective || isHighPower || isDangerousStatus) {
                const reason = isSuperEffective
                    ? `${mult}x super effective`
                    : isHighPower
                        ? `${detail.power} power`
                        : 'status';
                const label = `${opp.pokemon}'s ${detail.name} (${reason})`;
                if (!threats.includes(label)) threats.push(label);
            }
        });
    });
    return threats;
}

function buildPlayerTeamBattleContext(runState, opponentTeams = []) {
    const party = runState?.team || [];
    if (party.length === 0) return null;

    const opponents = [];
    const seen = new Set();
    let maxOpponentLevel = 0;

    opponentTeams.forEach(team => {
        (team || []).forEach(member => {
            if (member.level && member.level > maxOpponentLevel) {
                maxOpponentLevel = member.level;
            }

            const types = resolvePokemonTypes(member.pokemon, member.type);
            const abilities = resolvePokemonAbilities(member.pokemon);
            const key = `${member.pokemon}|${types.join('/')}`;
            if (seen.has(key)) return;
            seen.add(key);

            // Aanvalstypes van de tegenstander: types van zijn schadelijke moves, anders zijn eigen types
            const moveTypes = new Set();
            (member.moves || []).forEach(moveName => {
                const detail = emeraldMoveDetails.moves.find(
                    m => normalizeText(m.name) === normalizeText(moveName)
                );
                if (detail?.power && detail.type) moveTypes.add(detail.type);
            });
            const attackTypes = moveTypes.size > 0 ? [...moveTypes] : types;

            opponents.push({ pokemon: member.pokemon, types, abilities, attackTypes, moves: member.moves || [] });
        });
    });

    const guaranteed = abilities =>
        abilities.length === 1 && emeraldMechanics.abilityModifiers?.typeDefense?.[abilities[0]]
            ? abilities[0]
            : null;

    const playerRosterSummary = party
        .map(m => `${m.nickname} (${m.species}, Lv.${m.level})`)
        .join(', ');

    const lines = party.map(member => {
        const types = resolvePokemonTypes(member.species);
        const abilities = resolvePokemonAbilities(member.species);
        const header = `- ${member.nickname} (${member.species}, Lv.${member.level}, Type: ${types.join('/') || 'Unknown'})`;

        if (opponents.length === 0 || types.length === 0) {
            return `${header}: ${summarizeTypeMatchups(types, abilities)} | ${describeKnownMoves(member)}`;
        }

        const advantage = [];
        const disadvantage = [];

        opponents.forEach(opp => {
            const offense = Math.max(...types.map(t => getTypeMultiplier(t, opp.types, guaranteed(opp.abilities))));
            const defense = Math.max(...opp.attackTypes.map(t => getTypeMultiplier(t, types, guaranteed(abilities))));

            if (defense >= 2 && offense < 2) disadvantage.push(opp.pokemon);
            else if (offense >= 2 && defense <= 1) advantage.push(opp.pokemon);
        });

        const diff = maxOpponentLevel > 0 ? member.level - maxOpponentLevel : 0;
        const typeBad = disadvantage.length > 0 && advantage.length === 0;
        let verdict;
        if (diff >= 5) verdict = 'STRONG PICK (wins on level alone, NOT because of typing)';
        else if (diff < -5 || (diff <= -4 && advantage.length === 0)) {
            verdict = typeBad
                ? `DO NOT USE (underleveled AND type disadvantage vs ${disadvantage.join(', ')}; training does not fix this matchup)`
                : 'DO NOT USE YET (underleveled, train first)';
        }
        else if (advantage.length > 0 && disadvantage.length === 0) verdict = 'RECOMMENDED (type advantage)';
        else if (disadvantage.length > 0 && advantage.length === 0) verdict = 'RISKY (type disadvantage)';
        else verdict = 'OK as backup';

        const immune = describeImmuneOpponentMoves(types, guaranteed(abilities), opponents);
        const threats = describeThreateningOpponentMoves(types, guaranteed(abilities), opponents);
        const immuneText = immune.length > 0 ? ` | COMPLETELY IMMUNE TO (0 damage/no effect): ${immune.join(', ')}` : '';
        const threatText = threats.length > 0 ? ` | REAL THREATS TO WATCH OUT FOR: ${threats.join(', ')}` : '';

        return `${header} | VERDICT: ${verdict} | Type advantage vs: ${advantage.join(', ') || 'none'} | Type disadvantage vs: ${disadvantage.join(', ') || 'none'} | ${describeKnownMoves(member, opponents, guaranteed)}${immuneText}${threatText}`;
    });

    return `PLAYER ACTIVE PARTY ANALYSIS (calculated by backend — authoritative):
PLAYER'S OWN TEAM (the ONLY Pokemon the player owns): ${playerRosterSummary}
Opponent highest level: ${maxOpponentLevel || 'unknown'}

${lines.join('\n')}

IMPORTANT:
- ONLY recommend Pokemon from PLAYER'S OWN TEAM. NEVER tell the player to use or train the opponent's Pokemon.
- Base your advice ONLY on the VERDICT labels above and never contradict them: lead with STRONG PICK or RECOMMENDED Pokemon, mention RISKY ones as a warning, and tell the player to keep every Pokemon whose VERDICT starts with DO NOT USE out of the fight.
- Only suggest training a Pokemon if its VERDICT says "train first". If it says DO NOT USE with a type disadvantage, call it a bad matchup for this fight and do not suggest training it for this fight.
- For "watch out for", ONLY pick a move listed under "REAL THREATS TO WATCH OUT FOR" for the lead or backup Pokemon. NEVER warn that a Pokemon can be hit or affected by anything under "COMPLETELY IMMUNE TO" (for example, Ground-types like Skipper cannot be hit or paralyzed by Electric moves such as Thunder Wave, though non-Ground backups like Onion can).
- A 1x multiplier is NEUTRAL (never call it "strong" or "weak").
- Only claim a type advantage when the line says "Type advantage vs: ..." with names. Otherwise do not mention typing as a reason.
- Only mention moves of the player's Pokemon that appear under "Known moves". If it says NOT RECORDED, name no moves for that Pokemon. You may briefly ask the player which moves it knows.
- You may freely mention the OPPONENT's moves from the opponent data.`
}

// ---------------------------------------------------------------------------
// Generation III Stat-berekeningen (Natures, IV's, EV's)
// ---------------------------------------------------------------------------
function calcGen3Hp(baseHp, level, iv = 0, ev = 0, isShedinja = false) {
    if (isShedinja || baseHp === 1) return 1;
    return Math.floor(((2 * baseHp + iv + Math.floor(ev / 4)) * level) / 100) + level + 10;
}

function calcGen3OtherStat(baseStat, level, iv = 0, ev = 0, natureMult = 1.0) {
    const raw = Math.floor(((2 * baseStat + iv + Math.floor(ev / 4)) * level) / 100) + 5;
    return Math.floor(raw * natureMult);
}

// Berekent exacte stats voor tegenstanders (0 EVs, bekende IV's uit trainer-data)
function computeOpponentStatLine(pokemonName, level, iv = 0) {
    const entry = findPokemonEntryByName(pokemonName);
    const stats = entry?.base_stats;
    if (!stats || !level) return null;

    const isShedinja = normalizeText(pokemonName) === 'shedinja';
    const hp = calcGen3Hp(stats.hp, level, iv, 0, isShedinja);
    const atk = calcGen3OtherStat(stats.attack, level, iv, 0, 1.0);
    const def = calcGen3OtherStat(stats.defense, level, iv, 0, 1.0);
    const spa = calcGen3OtherStat(stats.special_attack, level, iv, 0, 1.0);
    const spd = calcGen3OtherStat(stats.special_defense, level, iv, 0, 1.0);
    const speNeutral = calcGen3OtherStat(stats.speed, level, iv, 0, 1.0);
    const speMin = calcGen3OtherStat(stats.speed, level, iv, 0, 0.9);
    const speMax = calcGen3OtherStat(stats.speed, level, iv, 0, 1.1);

    return `Calculated Gen III stats (Lv.${level}, ${iv} IVs, 0 EVs, neutral nature): HP ${hp} | Atk ${atk} | Def ${def} | SpA ${spa} | SpD ${spd} | Spe ${speNeutral} (nature range ${speMin}-${speMax})`;
}

// Berekent stat-bereik voor een speler-Pokémon bij een bepaald level en eventuele Nature
function computePlayerStatRange(entry, level, natureName = null) {
    const stats = entry?.base_stats;
    if (!stats || !level) return null;

    const isShedinja = normalizeText(entry.name) === 'shedinja';
    const natureData = natureName ? emeraldMechanics.natures?.[natureName] : null;

    const getNatureBounds = statKey => {
        if (!natureData) return [0.9, 1.1];
        if (natureData.up === statKey) return [1.1, 1.1];
        if (natureData.down === statKey) return [0.9, 0.9];
        return [1.0, 1.0];
    };

    const formatStatRange = (statKey, baseVal) => {
        const [minMult, maxMult] = getNatureBounds(statKey);
        const minVal = calcGen3OtherStat(baseVal, level, 0, 0, minMult);
        const maxVal = calcGen3OtherStat(baseVal, level, 31, 252, maxMult);
        return `${minVal}-${maxVal}`;
    };

    const hpMin = calcGen3Hp(stats.hp, level, 0, 0, isShedinja);
    const hpMax = calcGen3Hp(stats.hp, level, 31, 252, isShedinja);
    const natureLabel = natureName ? `${natureName} nature` : 'any nature';

    return `Calculated Gen III stat range at Level ${level} (${natureLabel}, 0 IV/0 EV to 31 IV/252 EV): HP ${hpMin}-${hpMax} | Atk ${formatStatRange('attack', stats.attack)} | Def ${formatStatRange('defense', stats.defense)} | SpA ${formatStatRange('special_attack', stats.special_attack)} | SpD ${formatStatRange('special_defense', stats.special_defense)} | Spe ${formatStatRange('speed', stats.speed)}`;
}

function detectLevelInPrompt(prompt) {
    const match = /\b(?:level|lvl\.?|lv\.?)\s*(\d{1,3})\b/i.exec(prompt);
    if (!match) return null;
    const lvl = Number(match[1]);
    return lvl >= 1 && lvl <= 100 ? lvl : null;
}

function detectNaturesInPrompt(prompt) {
    const question = normalizeText(prompt);
    const natures = Object.keys(emeraldMechanics.natures || {});

    return natures.filter(nature => {
        const normNature = normalizeText(nature);
        return new RegExp(`\\b${escapeRegExp(normNature)}\\b`).test(question);
    });
}

function formatTrainerItems(items) {
    if (!Array.isArray(items) || items.length === 0) return 'none';

    const counts = new Map();
    items.forEach(item => {
        counts.set(item, (counts.get(item) || 0) + 1);
    });

    return [...counts.entries()]
        .map(([item, count]) => (count > 1 ? `${item} (x${count})` : item))
        .join(', ');
}

function formatTrainerTeamMember(member) {
    const types = resolvePokemonTypes(member.pokemon, member.type);
    const abilities = resolvePokemonAbilities(member.pokemon);
    const details = [`Level ${member.level}`];

    if (types.length > 0) details.push(`Type: ${types.join('/')}`);
    if (abilities.length > 0) details.push(`Possible abilities: ${abilities.join('/')}`);
    if (member.held_item) details.push(`Held item: ${member.held_item}`);
    if (member.iv !== undefined) details.push(`IVs: ${member.iv}`);
    if (Array.isArray(member.moves) && member.moves.length > 0) {
        details.push(`Moves: ${member.moves.join(', ')}`);
    }

    const statLine = computeOpponentStatLine(member.pokemon, member.level, member.iv ?? 0);
    return statLine
        ? `- ${member.pokemon} (${details.join(' | ')})\n  ${statLine}`
        : `- ${member.pokemon} (${details.join(' | ')})`;
}

// ---------------------------------------------------------------------------
// Herkenning van Gym Leaders, Pokémon League-trainers en Boss Battles
// ---------------------------------------------------------------------------
function findGym(prompt) {
    const question = prompt.toLowerCase();

    const ordinalNumbers = {
        1: ['first', '1st'],
        2: ['second', '2nd'],
        3: ['third', '3rd'],
        4: ['fourth', '4th'],
        5: ['fifth', '5th'],
        6: ['sixth', '6th'],
        7: ['seventh', '7th'],
        8: ['eighth', '8th']
    };

    return emeraldGyms.gyms.find(gym => {
        const leader = gym.leader.toLowerCase();
        const location = gym.location.toLowerCase();

        const mentionsLeader = question.includes(leader);

        const mentionsTateOrLiza =
            leader === 'tate & liza' &&
            (question.includes('tate') || question.includes('liza'));

        const mentionsLocation = question.includes(location);

        const mentionsGymNumber =
            new RegExp(`\\bgym\\s*${gym.number}\\b`).test(question) ||
            new RegExp(`\\b${gym.number}(st|nd|rd|th|e|de)\\s*gym\\b`).test(question);

        const ordinals = ordinalNumbers[gym.number] || [];

        const mentionsOrdinal = ordinals.some(ordinal =>
            question.includes(`${ordinal} gym`) ||
            question.includes(`${ordinal} gym leader`) ||
            question.includes(`${ordinal}e gym`) ||
            question.includes(`${ordinal}e gymleider`)
        );

        return (
            mentionsLeader ||
            mentionsTateOrLiza ||
            mentionsLocation ||
            mentionsGymNumber ||
            mentionsOrdinal
        );
    });
}

function findLeagueTrainer(prompt) {
    const question = prompt.toLowerCase();

    const eliteFour = emeraldLeague.elite_four || [];
    const champion = emeraldLeague.champion;

    const foundEliteFour = eliteFour.find(trainer =>
        question.includes(trainer.name.toLowerCase())
    );

    if (foundEliteFour) {
        return { type: 'elite_four', trainer: foundEliteFour };
    }

    if (champion && question.includes(champion.name.toLowerCase())) {
        return { type: 'champion', trainer: champion };
    }

    return null;
}

const BOSS_LOCATION_ALIASES = [
    { context: 'Mt Chimney', keywords: ['mt chimney', 'mount chimney', 'chimney'] },
    { context: 'Magma Hideout', keywords: ['magma hideout', 'hideout'] },
    { context: 'Mossdeep', keywords: ['mossdeep'] },
    { context: 'Weather Institute', keywords: ['weather institute'] },
    { context: 'Seafloor Cavern', keywords: ['seafloor cavern', 'seafloor'] },
    { context: 'Victory Road', keywords: ['victory road'] },
    { context: 'Mauville', keywords: ['mauville'] },
    { context: 'Route 103', keywords: ['route 103'] },
    { context: 'Rustboro', keywords: ['rustboro'] },
    { context: 'Route 110', keywords: ['route 110'] },
    { context: 'Lilycove', keywords: ['lilycove'] },
    { context: 'Route 119', keywords: ['route 119'] }
];

function findBossTrainers(prompt) {
    const question = normalizeText(prompt);
    const bosses = emeraldBossTrainers.boss_trainers || [];

    if (bosses.length === 0) return [];

    const mentionsMagma = /\bteam magma\b/.test(question);
    const mentionsAqua = /\bteam aqua\b/.test(question);

    let matches = bosses.filter(boss => {
        const namePattern = new RegExp(`\\b${escapeRegExp(normalizeText(boss.name))}\\b`);
        if (namePattern.test(question)) return true;
        if (mentionsMagma && boss.group === 'Team Magma') return true;
        if (mentionsAqua && boss.group === 'Team Aqua') return true;
        return false;
    });

    if (matches.length === 0) return [];

    // Filter op gevechtslocatie als de gebruiker die noemt (bijv. "Maxie op Mt. Chimney")
    const matchedLocation = BOSS_LOCATION_ALIASES.find(entry =>
        entry.keywords.some(kw => question.includes(kw))
    );

    if (matchedLocation) {
        const locationFiltered = matches.filter(
            boss => normalizeText(boss.battle_context) === normalizeText(matchedLocation.context)
        );
        if (locationFiltered.length > 0) {
            matches = locationFiltered;
        }
    }

    // Filter Rival-gevechten op gekozen starter als de gebruiker die noemt
    const starterVariants = ['mudkip', 'torchic', 'treecko'];
    const mentionedStarter = starterVariants.find(s => new RegExp(`\\b${s}\\b`).test(question));

    if (mentionedStarter) {
        const starterFiltered = matches.filter(
            boss => normalizeText(boss.player_starter_variant || '') === mentionedStarter
        );
        if (starterFiltered.length > 0) {
            matches = starterFiltered;
        }
    }

    return matches;
}

function findRegularTrainers(prompt, allowLocationFallback = false) {
    const normalizedPrompt = normalizeText(prompt);
    if (!normalizedPrompt) return [];

    const trainers = emeraldRegularTrainers.trainers || [];

    // Alleen rematches ophalen als de speler daar expliciet naar vraagt.
    const wantsRematches = /\b(rematch|rematches)\b/i.test(prompt);

    const relevantTrainers = trainers.filter(trainer => {
        const category = normalizeText(trainer.category || '');

        if (wantsRematches) {
            return category === 'rematch';
        }

        return (
            category === 'regular' ||
            category === 'evil_team_grunt'
        );
    });

    // Eerst zoeken op trainernaam (met woordgrenzen zodat "Ed" niet matcht op "speed").
    const nameMatches = relevantTrainers.filter(trainer => {
        const name = normalizeText(trainer.name || '');
        const fullName = normalizeText(trainer.full_name || '');
        const trainerClass = normalizeText(trainer.trainer_class || '');
        const combined = name && trainerClass ? `${trainerClass} ${name}` : '';

        return [name, fullName, combined].some(
            term => term && new RegExp(`\\b${escapeRegExp(term)}\\b`).test(normalizedPrompt)
        );
    });

    if (nameMatches.length > 0) {
        return nameMatches.slice(0, 3);
    }

    if (!allowLocationFallback) return [];

    return relevantTrainers
        .filter(trainer => {
            const location = normalizeText(trainer.location || '');
            return location && new RegExp(`\\b${escapeRegExp(location)}\\b`).test(normalizedPrompt);
        })
        .slice(0, 3);
}

function formatRegularTrainer(trainer) {
    const lines = [
        `Trainer: ${trainer.full_name || trainer.name}`,
        `*Location: ${trainer.location}`,
        `*Battle format: ${trainer.battle_format || 'unknown'}`,
        `*Highest level: ${trainer.highest_level ?? 'unknown'}`
    ];

    if (trainer.trainer_items?.length > 0) {
        lines.push(
            `*Trainer items: ${formatTrainerItems(trainer.trainer_items)}`
        );
    }

    lines.push('*Team:');

    for (const member of trainer.team || []) {
        lines.push(formatTrainerTeamMember(member));
    }

    lines.push('*Defensive type matchups:');
    lines.push(buildTeamMatchupsText(trainer.team || []));

    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Niet-ondersteunde games herkennen
// ---------------------------------------------------------------------------
const DISTINCTIVE_OTHER_GAMES = [
    'ruby',
    'sapphire',
    'omega ruby',
    'alpha sapphire',
    'firered',
    'fire red',
    'leafgreen',
    'leaf green',
    'heartgold',
    'heart gold',
    'soulsilver',
    'soul silver'
];

const AMBIGUOUS_OTHER_GAMES = [
    'red',
    'blue',
    'yellow',
    'gold',
    'silver',
    'crystal',
    'diamond',
    'pearl',
    'platinum',
    'black',
    'white',
    'black 2',
    'white 2',
    'x',
    'y',
    'sun',
    'moon',
    'ultra sun',
    'ultra moon',
    'sword',
    'shield',
    'scarlet',
    'violet'
];

function gameListToPattern(games) {
    return games
        .map(game => escapeRegExp(game).replace(/\s+/g, '\\s+'))
        .join('|');
}

const distinctiveGamePattern = new RegExp(
    `\\b(?:${gameListToPattern(DISTINCTIVE_OTHER_GAMES)})\\b`
);
const ambiguousGamePattern = new RegExp(
    `\\b(?:pokemon|in|for)\\s+(?:${gameListToPattern(AMBIGUOUS_OTHER_GAMES)})\\b|\\b(?:${gameListToPattern(AMBIGUOUS_OTHER_GAMES)})\\s+version\\b`
);

function isUnsupportedGameQuestion(prompt) {
    const question = normalizeText(prompt);

    return (
        distinctiveGamePattern.test(question) ||
        ambiguousGamePattern.test(question)
    );
}

// ---------------------------------------------------------------------------
// Pokémon-kennisbank
// ---------------------------------------------------------------------------
function findPokemon(prompt) {
    const question = normalizeText(prompt);
    const found = [];

    emeraldPokemon.pokemon.forEach(entry => {
        const name = normalizeText(entry.name);
        const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(name)}($|[^a-z0-9])`);
        const match = pattern.exec(question);

        if (match) {
            found.push({ entry, position: match.index });
        }
    });

    return found
        .sort((a, b) => a.position - b.position)
        .map(item => item.entry);
}

function findUnobtainablePokemon(prompt) {
    const question = normalizeText(prompt);
    const found = [];

    emeraldPokemon.unobtainable_in_emerald.forEach(rawName => {
        const name = normalizeText(rawName);
        const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(name)}($|[^a-z0-9])`);
        const match = pattern.exec(question);

        if (match) {
            found.push({ name: rawName, position: match.index });
        }
    });

    return found
        .sort((a, b) => a.position - b.position)
        .map(item => item.name);
}

function findOutOfGenerationPokemon(prompt) {
    const question = normalizeText(prompt);
    const found = [];

    nationalDex.pokemon.forEach(entry => {
        if ((entry.generation || 0) <= 3) return;

        const candidates = new Set([
            normalizeText(entry.name),
            normalizeText((entry.identifier || '').replace(/-/g, ' '))
        ]);

        for (const candidate of candidates) {
            if (!candidate) continue;
            const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(candidate)}($|[^a-z0-9])`);
            const match = pattern.exec(question);
            if (match) {
                found.push({ entry, position: match.index });
                break;
            }
        }
    });

    return found
        .sort((a, b) => a.position - b.position)
        .map(item => item.entry);
}

function findAbilities(prompt) {
    const question = normalizeText(prompt);

    return getAllKnownAbilityEntries().filter(ability => {
        const name = normalizeText(ability.name);
        const pattern = new RegExp(
            `(^|[^a-z0-9])${escapeRegExp(name)}($|[^a-z0-9])`
        );

        return pattern.test(question);
    });
}

function getAllKnownAbilityEntries() {
    const byKey = new Map();

    emeraldAbilities.abilities.forEach(ability => {
        byKey.set(normalizeText(ability.name), ability);
    });

    emeraldPokemon.pokemon.forEach(poke => {
        (poke.abilities || []).forEach(abilityName => {
            const key = normalizeText(abilityName);
            if (!byKey.has(key)) {
                byKey.set(key, {
                    name: abilityName,
                    generation: 3,
                    data_status: 'not_yet_researched'
                });
            }
        });
    });

    return [...byKey.values()];
}

function buildAbilityContext(prompt) {
    const found = findAbilities(prompt);

    if (found.length === 0) return null;

    const blocks = found.map(ability => {
        const lines = [
            `Ability: ${ability.name}`,
            `Generation: ${ability.generation}`
        ];

        if (ability.data_status !== 'verified') {
            lines.push('Detailed effects have not yet been verified. Do not guess.');
            return lines.join('\n');
        }

        if (ability.effects?.battle) {
            lines.push(`Battle effect: ${ability.effects.battle}`);
        }

        if (ability.effects?.overworld) {
            lines.push(`Overworld effect: ${ability.effects.overworld}`);
        }

        if (ability.limitations?.length > 0) {
            lines.push(`Limitations: ${ability.limitations.join(' ')}`);
        }

        return lines.join('\n');
    });

    return `RELEVANT ABILITY DATA (Pokemon Emerald, Generation III):\n\n${blocks.join('\n\n')}

IMPORTANT:
- Use only the ability effects and limitations listed above.
- Do not invent additional effects.
- Do not apply effects from other generations.`;
}

function buildBattleMechanicsContext(prompt, opponentTeams = []) {
    const question = normalizeText(prompt);
    const sections = [];

    // 1. Natures genoemd in de vraag
    const mentionedNatures = detectNaturesInPrompt(prompt);
    if (mentionedNatures.length > 0) {
        const natureLines = mentionedNatures.map(nature => {
            const mod = emeraldMechanics.natures[nature];
            if (!mod || (!mod.up && !mod.down)) {
                return `- ${nature}: Neutral nature (no stat changes, 1.0x all stats).`;
            }
            return `- ${nature}: +10% (1.1x) ${mod.up}, -10% (0.9x) ${mod.down}.`;
        });
        sections.push(`MENTIONED NATURES (Generation III):\n${natureLines.join('\n')}`);
    }

    // 2. Status conditions genoemd in de vraag
    const statusMap = emeraldMechanics.statusConditions || {};
    const statusKeywords = [
        { key: 'Paralysis', patterns: ['paralysis', 'paralyzed', 'paralyze', 'para'] },
        { key: 'Burn', patterns: ['burn', 'burned', 'burning'] },
        { key: 'Poison', patterns: ['poison', 'poisoned'] },
        { key: 'Badly Poisoned', patterns: ['badly poisoned', 'toxic'] },
        { key: 'Freeze', patterns: ['freeze', 'frozen', 'thaw'] },
        { key: 'Sleep', patterns: ['sleep', 'asleep', 'drowsy'] }
    ];

    const matchedStatuses = statusKeywords
        .filter(item => item.patterns.some(p => new RegExp(`\\b${escapeRegExp(p)}\\b`).test(question)))
        .map(item => item.key);

    if (matchedStatuses.length > 0) {
        const statusLines = matchedStatuses
            .filter(key => statusMap[key])
            .map(key => `- ${key}: ${statusMap[key].gen3_notes}`);
        if (statusLines.length > 0) {
            sections.push(`RELEVANT STATUS CONDITION MECHANICS (Generation III):\n${statusLines.join('\n')}`);
        }
    }

    // 3. Moves met stat-multipliers of status-effecten (in de vraag OF op het team van de tegenstander)
    const moveEffects = emeraldMechanics.moveEffects || {};
    const opponentMoveNames = new Set();
    opponentTeams.forEach(team => {
        (team || []).forEach(member => {
            (member.moves || []).forEach(move => opponentMoveNames.add(normalizeText(move)));
        });
    });

    const relevantMoves = Object.entries(moveEffects).filter(([moveName]) => {
        const normMove = normalizeText(moveName);
        const inPrompt = new RegExp(`\\b${escapeRegExp(normMove)}\\b`).test(question);
        const inOpponentMoves = opponentMoveNames.has(normMove);
        return inPrompt || inOpponentMoves;
    });

    if (relevantMoves.length > 0) {
        const moveLines = relevantMoves.map(
            ([moveName, info]) => `- ${moveName} (${info.category}): ${info.effect}`
        );
        sections.push(`RELEVANT MOVE MULTIPLIERS & EFFECTS (Generation III):\n${moveLines.join('\n')}`);
    }

    // 4. Stat stages referentie als de vraag over stages/boosts/drops gaat
    const asksStages = /\b(stage|stages|boost|boosted|drop|lower|raise|dragon dance|swords dance|bulk up|calm mind|belly drum|screech|charm|intimidate)\b/.test(question);
    if (asksStages && Object.keys(emeraldMechanics.statStages || {}).length > 0) {
        const stageSummary = Object.entries(emeraldMechanics.statStages)
            .map(([stage, val]) => `${Number(stage) > 0 ? `+${stage}` : stage}: ${val.multiplier}x (${val.numerator}/${val.denominator})`)
            .join(', ');
        sections.push(`GENERATION III STAT STAGE MULTIPLIERS (Atk, Def, SpA, SpD, Spe):\n${stageSummary}`);
    }

    return sections.length > 0 ? sections.join('\n\n') : null;
}

function buildMoveDetailsContext(prompt, opponentTeams = []) {
    const question = normalizeText(prompt);
    const opponentMoves = new Set();

    opponentTeams.forEach(team => {
        (team || []).forEach(member => {
            (member.moves || []).forEach(m => opponentMoves.add(normalizeText(m)));
        });
    });

    const matchedMoves = emeraldMoveDetails.moves.filter(move => {
        const normName = normalizeText(move.name);
        if (normName.length < 3) return false;
        const inOpponent = opponentMoves.has(normName);
        const inPrompt = new RegExp(`(^|[^a-z0-9])${escapeRegExp(normName)}($|[^a-z0-9])`).test(question);
        return inOpponent || inPrompt;
    });

    if (matchedMoves.length === 0) return null;

    const lines = matchedMoves.slice(0, 24).map(m => {
        const powerText = m.power !== null ? `Power: ${m.power}` : 'Power: —';
        const accText = m.accuracy !== null ? `Acc: ${m.accuracy}%` : 'Acc: —';
        const prioText = m.priority !== 0 ? ` | Priority: ${m.priority > 0 ? `+${m.priority}` : m.priority}` : '';
        return `- ${m.name} (${m.type}, ${m.category} | ${powerText} | ${accText} | PP: ${m.pp ?? '?'}${prioText}): ${m.effect}`;
    });

    return `VERIFIED GENERATION III MOVE DATA:\n${lines.join('\n')}\n\nIMPORTANT: Describe move effects strictly using the verified data above; never invent accuracy or status effects.`;
}

function buildEvIvContext(prompt) {
    const question = normalizeText(prompt);
    const asksEvOrIv = /\b(ev|evs|iv|ivs|effort value|effort values|individual value|individual values|ev train|ev training|macho brace|pokerus|hp up|protein|iron|calcium|zinc|carbos)\b/.test(question);

    if (!asksEvOrIv) return null;

    const rules = emeraldEvYields.iv_ev_rules || {};
    const lines = [
        'GENERATION III IV & EV MECHANICS:',
        `- IVs: ${rules.iv_range || '0 to 31 per stat.'}`,
        `- EV Caps: ${rules.ev_caps || 'Max 252 per stat, 510 total.'}`,
        `- Stat Scaling: ${rules.stat_scaling || '4 EVs = +1 stat at Level 100.'}`,
        `- Vitamins: ${rules.vitamins || 'Up to 100 EVs per stat.'}`,
        `- Multipliers: ${rules.multipliers || 'Macho Brace and Pokerus each give 2x EVs (4x together).'}`,
        `- Exp. Share: ${rules.exp_share_rule || 'Full base EV yield granted to all participants.'}`
    ];

    // Zoek EV yields van genoemde Pokémon óf als speler vraagt welke Pokémon een bepaalde stat-EV droppen
    const mentionedPokemon = findPokemon(prompt);
    if (mentionedPokemon.length > 0) {
        const yieldLines = mentionedPokemon.map(poke => {
            const evEntry = emeraldEvYields.pokemon.find(
                e => normalizeText(e.name) === normalizeText(poke.name)
            );
            if (!evEntry) return `- ${poke.name}: EV yield not found.`;
            const yieldParts = Object.entries(evEntry.ev_yield || {}).map(
                ([stat, val]) => `+${val} ${stat.replace('_', ' ')}`
            );
            return `- ${evEntry.name}: ${yieldParts.length > 0 ? yieldParts.join(', ') : 'none'} (Total: ${evEntry.total_ev_yield})`;
        });
        lines.push('\nEV YIELDS FOR MENTIONED POKEMON:', ...yieldLines);
    }

    const statSearchMap = [
        { key: 'speed', keywords: ['speed ev', 'speed evs', 'train speed'] },
        { key: 'attack', keywords: ['attack ev', 'attack evs', 'train attack'] },
        { key: 'special_attack', keywords: ['special attack ev', 'sp atk ev', 'spa ev', 'train special attack'] },
        { key: 'hp', keywords: ['hp ev', 'hp evs', 'train hp'] },
        { key: 'defense', keywords: ['defense ev', 'defense evs', 'train defense'] },
        { key: 'special_defense', keywords: ['special defense ev', 'sp def ev', 'spd ev', 'train special defense'] }
    ];

    const requestedStat = statSearchMap.find(s => s.keywords.some(kw => question.includes(kw)));
    if (requestedStat) {
        const obtainableByName = new Map(
            emeraldPokemon.pokemon.map(p => [normalizeText(p.name), p])
        );

        // Real regional Hoenn Dex numbers are 1-202; higher numbers are
        // National Dex entries and should sort after the Hoenn natives.
        const REGIONAL_DEX_MAX = 202;
        const hoennRank = p =>
            typeof p?.hoenn_dex === 'number' && p.hoenn_dex <= REGIONAL_DEX_MAX
                ? p.hoenn_dex
                : Infinity;

        const droppers = emeraldEvYields.pokemon
            .filter(p => obtainableByName.has(normalizeText(p.name)) && (p.ev_yield?.[requestedStat.key] || 0) > 0)
            .sort((a, b) => {
                const ra = hoennRank(obtainableByName.get(normalizeText(a.name)));
                const rb = hoennRank(obtainableByName.get(normalizeText(b.name)));
                if (ra !== rb) return ra - rb;
                return a.national_dex - b.national_dex;
            })
            .slice(0, 20)
            .map(p => `${p.name} (+${p.ev_yield[requestedStat.key]})`);

        if (droppers.length > 0) {
            lines.push(`\nOBTAINABLE EMERALD POKEMON THAT YIELD ${requestedStat.key.toUpperCase()} EVs (sample):\n- ${droppers.join(', ')}`);
        }
    }

    return lines.join('\n');
}

function buildItemContext(prompt, opponentTeams = []) {
    const question = normalizeText(prompt);
    const opponentHeldItems = new Set();

    opponentTeams.forEach(team => {
        (team || []).forEach(member => {
            if (member.held_item) opponentHeldItems.add(normalizeText(member.held_item));
        });
    });

    const matchedItems = emeraldItems.items.filter(item => {
        const normName = normalizeText(item.name);
        if (normName.length < 4) return false;
        const inOpponent = opponentHeldItems.has(normName);
        const inPrompt = new RegExp(`(^|[^a-z0-9])${escapeRegExp(normName)}($|[^a-z0-9])`).test(question);
        return inOpponent || inPrompt;
    });

    if (matchedItems.length === 0) return null;

    const lines = matchedItems.slice(0, 12).map(item => {
        const locText = item.emerald_location
            ? ` | Emerald Location: ${item.emerald_location}`
            : '';
        return `- ${item.name}: ${item.effect}${locText}`;
    });

    return `VERIFIED POKEMON EMERALD ITEM DATA:\n${lines.join('\n')}`;
}

function formatEvolutionMethod(evolution) {
    if (!evolution) return 'unknown method';

    if (evolution.method === 'beauty') {
        const minimum = evolution.condition?.minimum;
        let description = 'Beauty condition';

        if (minimum !== undefined) {
            description += ` (minimum Beauty: ${minimum})`;
        }

        if (evolution.trigger === 'level_up') {
            description += ', followed by leveling up';
        }

        return description;
    }

    if (evolution.method === 'stone') {
        return evolution.item ? `use ${evolution.item}` : 'evolution stone';
    }

    if (evolution.method === 'friendship') {
        return evolution.condition && evolution.condition !== 'friendship'
            ? `high friendship (${evolution.condition})`
            : 'high friendship';
    }

    if (evolution.method === 'trade') {
        return evolution.item ? `trade holding ${evolution.item}` : 'trade';
    }

    if (evolution.level !== undefined) {
        return evolution.condition
            ? `level ${evolution.level} (${evolution.condition})`
            : `level ${evolution.level}`;
    }

    return evolution.method;
}

function describeEvolution(entry) {
    const lines = [];

    if (entry.evolution?.from) {
        lines.push(`Evolves from ${entry.evolution.from} (${formatEvolutionMethod(entry.evolution)}).`);
    } else {
        lines.push('Basic form (no pre-evolution).');
    }

    const evolvesInto = emeraldPokemon.pokemon.filter(
        other => other.evolution?.from === entry.name
    );

    if (evolvesInto.length > 0) {
        const intoText = evolvesInto
            .map(other => `${other.name} (${formatEvolutionMethod(other.evolution)})`)
            .join(', ');
        lines.push(`Evolves into: ${intoText}.`);
    } else {
        lines.push('Final stage (does not evolve further in Generation III).');
    }

    return lines.join(' ');
}

function formatRange(range) {
    if (!Array.isArray(range) || range.length === 0) return '';
    return range[0] === range[range.length - 1]
        ? `${range[0]}`
        : `${range[0]}-${range[range.length - 1]}`;
}

function formatAcquisitionMethod(method) {
    const parts = [];

    if (method.location) parts.push(`Location: ${method.location}`);

    if (Array.isArray(method.locations)) {
        method.locations.forEach(loc => {
            let text = `Location: ${loc.location}`;
            if (loc.level_range) text += `, levels ${formatRange(loc.level_range)}`;
            if (loc.encounter_rate) text += `, encounter rate ${loc.encounter_rate}`;
            parts.push(text);
        });
    }

    if (method.level !== undefined) parts.push(`Level: ${method.level}`);
    if (method.level_range) parts.push(`Level range: ${formatRange(method.level_range)}`);
    if (method.encounter_rate) parts.push(`Encounter rate: ${method.encounter_rate}`);
    if (method.details) parts.push(`Details: ${method.details}`);

    if (Array.isArray(method.special_conditions) && method.special_conditions.length > 0) {
        parts.push(`Special conditions: ${method.special_conditions.join(' ')}`);
    }

    return `- ${method.method}${parts.length > 0 ? ` | ${parts.join(' | ')}` : ''}`;
}

function describeAvailability(entry) {
    const availability = emeraldAvailability.availability.find(
        item => normalizeText(item.pokemon) === normalizeText(entry.name)
    );

    if (!availability || !Array.isArray(availability.methods) || availability.methods.length === 0) {
        if (entry.evolution?.from) {
            return `No direct encounter entry yet. It can be obtained by evolving ${entry.evolution.from} (${formatEvolutionMethod(entry.evolution)}).`;
        }

        const methodsHint = Array.isArray(entry.obtainability_methods) && entry.obtainability_methods.length > 0
            ? ` Obtainability category: ${entry.obtainability_methods.join(', ')}.`
            : '';

        return `Confirmed obtainable in Pokemon Emerald, but exact route/location details have not yet been populated in emerald-availability.json.${methodsHint} Do not guess locations.`;
    }

    return availability.methods.map(formatAcquisitionMethod).join('\n');
}

function describeMoves(entry) {
    const learnset = emeraldMoves.move_learnsets.find(
        item => normalizeText(item.pokemon) === normalizeText(entry.name)
    );

    const categories = ['level_up', 'tm', 'hm', 'move_tutor', 'egg_moves'];

    const hasData =
        learnset &&
        categories.some(key => Array.isArray(learnset[key]) && learnset[key].length > 0);

    if (!learnset || learnset.data_status === 'not_yet_researched' || !hasData) {
        return 'NOT YET RESEARCHED. Do not list, suggest or guess any moves this Pokemon can learn.';
    }

    const lines = [];

    if (learnset.level_up?.length > 0) {
        lines.push(`Level-up: ${learnset.level_up.map(m => `Lv${m.level} ${m.move}`).join(', ')}`);
    }
    if (learnset.tm?.length > 0) {
        lines.push(`TM: ${learnset.tm.map(m => `${m.machine} ${m.move}`).join(', ')}`);
    }
    if (learnset.hm?.length > 0) {
        lines.push(`HM: ${learnset.hm.map(m => `${m.machine} ${m.move}`).join(', ')}`);
    }
    if (learnset.move_tutor?.length > 0) {
        lines.push(`Move Tutor: ${learnset.move_tutor.map(m => m.move).join(', ')}`);
    }
    if (learnset.egg_moves?.length > 0) {
        lines.push(`Egg moves: ${learnset.egg_moves.map(m => m.move).join(', ')}`);
    }

    lines.push('Categories not listed above are not verified.');

    return lines.join('\n');
}

function describeAbilities(entry) {
    const abilities = entry.abilities || [];

    if (abilities.length === 0) {
        return 'No verified ability information available.';
    }

    const descriptions = abilities.map(abilityName => {
        const ability = emeraldAbilities.abilities.find(
            item => normalizeText(item.name) === normalizeText(abilityName)
        );

        if (!ability || ability.data_status !== 'verified') {
            return `${abilityName}: Detailed effects have not yet been researched. Do not guess.`;
        }

        const lines = [`${ability.name}:`];

        if (ability.effects?.battle) {
            lines.push(`Battle effect: ${ability.effects.battle}`);
        }

        if (ability.effects?.overworld) {
            lines.push(`Overworld effect: ${ability.effects.overworld}`);
        }

        if (ability.limitations?.length > 0) {
            lines.push(`Limitations: ${ability.limitations.join(' ')}`);
        }

        return lines.join(' ');
    });

    return descriptions.join('\n');
}

function buildPokemonContext(prompt) {
    const found = findPokemon(prompt);
    const unobtainable = findUnobtainablePokemon(prompt);

    if (found.length === 0 && unobtainable.length === 0) return null;

    const sections = [];
    const requestedLevel = detectLevelInPrompt(prompt);
    const requestedNatures = detectNaturesInPrompt(prompt);
    const activeNature = requestedNatures.length === 1 ? requestedNatures[0] : null;
    const wantsMoves = /\b(moves?|learn|learnset|tm|hm|tutor|teach)\b/i.test(prompt);
    if (found.length > 0) {
        const shown = found.slice(0, MAX_POKEMON_IN_CONTEXT);

        const blocks = shown.map(entry => {
            const types = entry.types || [];
            const abilities = entry.abilities || [];
            const stats = entry.base_stats || {};

            const baseStats = [
                `HP: ${stats.hp ?? 'unknown'}`,
                `Attack: ${stats.attack ?? 'unknown'}`,
                `Defense: ${stats.defense ?? 'unknown'}`,
                `Special Attack: ${stats.special_attack ?? 'unknown'}`,
                `Special Defense: ${stats.special_defense ?? 'unknown'}`,
                `Speed: ${stats.speed ?? 'unknown'}`
            ].join(' | ');

            const dexInfo = entry.in_hoenn_dex
                ? `National Dex: #${entry.national_dex} | Hoenn Dex: #${entry.hoenn_dex}`
                : `National Dex: #${entry.national_dex} | Hoenn Dex: none (post-game / National Dex species)`;

            const obtainabilityMethods = Array.isArray(entry.obtainability_methods) && entry.obtainability_methods.length > 0
                ? entry.obtainability_methods.join(', ')
                : 'verified';

            const computedRange = requestedLevel
                ? computePlayerStatRange(entry, requestedLevel, activeNature)
                : null;

            const blockLines = [
                `Pokemon: ${entry.name}`,
                dexInfo,
                `Obtainability in Emerald: Obtainable in-game (${obtainabilityMethods})`,
                `Type (Generation III): ${types.join('/') || 'unknown'}`,
                `Abilities (Generation III): ${abilities.join(', ') || 'unknown'}`,
                `Ability effects (Generation III):\n${describeAbilities(entry)}`,
                `Base stats (Generation III): ${baseStats}`
            ];

            if (computedRange) {
                blockLines.push(computedRange);
            }

            blockLines.push(
                `Evolution: ${describeEvolution(entry)}`,
                `Defensive type matchups (calculated by the backend including ability modifiers): ${summarizeTypeMatchups(types, abilities)}`,
                `How to obtain in Emerald:\n${describeAvailability(entry)}`,
                `Move learnset: ${wantsMoves ? describeMoves(entry) : 'Not requested for this question. Do not guess moves.'}`
            );

            return blockLines.join('\n');
        });

        let text = `RELEVANT POKEMON DATA (Pokemon Emerald, Generation III):\n\n${blocks.join('\n\n')}`;

        if (found.length > shown.length) {
            const skipped = found.slice(shown.length).map(entry => entry.name).join(', ');
            text += `\n\nNOTE: Data for these mentioned Pokemon was not included to save space: ${skipped}. Do not guess their data.`;
        }

        text += `\n\nIMPORTANT:
- All attacking types that are not listed under "Weak to", "Resists" or "Immune to" deal neutral (1x) damage.
- STAB (Same-Type Attack Bonus) gives a ${emeraldMechanics.stabMultiplier || 1.5}x multiplier when a move's type matches one of the attacker's types.
- The multipliers and stat calculations were computed by the backend and are authoritative. Do not recalculate or contradict them.
- Use abilities, base stats, evolution, location and level information exactly as written.
- Do not invent missing or unknown data.
- Use ability effects and limitations exactly as provided. Never invent additional ability effects.`;

        sections.push(text);
    }

    if (unobtainable.length > 0) {
        sections.push(
            `UNOBTAINABLE GENERATION III POKEMON MENTIONED:\n` +
            unobtainable
                .map(name => `- ${name}: Exists in Generation III game data, but is NOT normally obtainable in-game in Pokemon Emerald (requires trading from another Gen III game or an external event).`)
                .join('\n')
        );
    }

    return sections.join('\n\n');
}

// ---------------------------------------------------------------------------
// Context voor het AI-model opbouwen
// ---------------------------------------------------------------------------
function buildContext(prompt, options = {}) {
    const context = [];
    const gyms = emeraldGyms.gyms || [];
    const eliteFour = emeraldLeague.elite_four || [];
    const champion = emeraldLeague.champion;
    const activeOpponentTeams = [];

    const question = prompt.toLowerCase();
    const wantsHardcore =
        options.ruleset === 'hardcore' || /\bhardcore\b/i.test(prompt);
    const capLabel = wantsHardcore ? 'Level cap' : 'Highest level';

    // Algemene spelinformatie
    context.push(
        `GAME: ${emeraldGyms.game || 'Pokemon Emerald'}`,
        `REGION: ${emeraldGyms.region || 'Hoenn'}`
    );

    // Gym-voortgang automatisch uit de JSON halen
    if (gyms.length > 0 && /\b(gyms?|badges?|leaders?)\b/i.test(prompt)) {
        const firstGym = gyms[0];
        const finalGym = gyms[gyms.length - 1];

        const gymOverview = gyms
            .map(gym =>
                `- Gym ${gym.number}: ${gym.leader} (${gym.location}, ${gym.type.join('/')}, ${capLabel} ${gym.level_cap})`
            )
            .join('\n');

        context.push(
            `GYM PROGRESSION:
There are exactly ${gyms.length} Gym Leaders in this game's knowledge base.
The first Gym Leader is ${firstGym.leader} in ${firstGym.location}.
The final Gym Leader is ${finalGym.leader} in ${finalGym.location}.
Gym ${finalGym.number} is the FINAL Gym. There is no Gym ${finalGym.number + 1}.

Complete Gym overview:
${gymOverview}`
        );
    }

    // Bepalen of de vraag over de Pokémon League gaat
    const isLeagueQuestion =
        question.includes('elite four') ||
        question.includes('elite 4') ||
        question.includes('pokemon league') ||
        question.includes('pokémon league') ||
        question.includes('victory road') ||
        question.includes('champion') ||
        question.includes('wallace') ||
        question.includes('sidney') ||
        question.includes('phoebe') ||
        question.includes('glacia') ||
        question.includes('drake') ||
        question.includes('after the 8th gym') ||
        question.includes('after the eighth gym');

    if (isLeagueQuestion && emeraldLeague) {
        const progressionText = (emeraldLeague.progression || [])
            .map(step => `- ${step}`)
            .join('\n');

        const eliteFourOverview = eliteFour
            .map(trainer =>
                `- ${trainer.number}. ${trainer.name} (${trainer.specialty}), highest level: ${trainer.highest_level}, Elite Four level cap: ${trainer.level_cap}`
            )
            .join('\n');

        const eliteFourCapRule =
            emeraldLeague.level_cap_rules?.elite_four?.description ||
            'No Elite Four level cap information is available.';

        const championCapRule =
            emeraldLeague.level_cap_rules?.champion?.description ||
            (champion
                ? `The player must not have any Pokemon above level ${champion.level_cap} before challenging Champion ${champion.name}.`
                : 'No Champion level cap information is available.');

        context.push(
            `POKEMON LEAGUE PROGRESSION:
${progressionText}

ELITE FOUR OVERVIEW:
${eliteFourOverview}

ELITE FOUR LEVEL CAP RULE:
${eliteFourCapRule}

CHAMPION LEVEL CAP RULE:
${championCapRule}

The Elite Four must be challenged in the order listed in the knowledge base.
The Elite Four level cap is based on the highest-level Pokemon used by the FINAL Elite Four member, Drake.
The same Elite Four level cap applies to all four Elite Four battles.`
        );

        if (champion) {
            const championTeam = (champion.team || [])
                .map(formatTrainerTeamMember)
                .join('\n');

            context.push(
                `CHAMPION DATA:
Champion: ${champion.name}
Specialty: ${champion.specialty}
Level cap: ${champion.level_cap}
Highest level: ${champion.highest_level}
Ace Pokemon: ${champion.ace}
Trainer items: ${formatTrainerItems(champion.trainer_items)}

Champion team:
${championTeam}

IMPORTANT:
The Champion battle takes place immediately after defeating Drake.
The player is already inside the Pokemon League.
Do not say that the player must travel to or enter the Pokemon League again.`
            );
        }
    }

    // Specifieke Gym-gegevens toevoegen als er een match is
    const foundGym = findGym(prompt);

    if (foundGym) {
        activeOpponentTeams.push(foundGym.team);
        const teamText = foundGym.team
            .map(formatTrainerTeamMember)
            .join('\n');

        const typeMatchupsText = buildTeamMatchupsText(foundGym.team);

        context.push(
            `RELEVANT GYM DATA:
Gym: ${foundGym.number}
Leader: ${foundGym.leader}
Location: ${foundGym.location}
Type: ${foundGym.type.join(', ')}
Badge reward (NOT yet owned, only given after winning): ${foundGym.badge}
${capLabel}: ${foundGym.level_cap}
Battle format: ${foundGym.battle_format}
Trainer items: ${formatTrainerItems(foundGym.trainer_items)}

IMPORTANT:
Single battle means one active Pokemon per side at a time.
It does NOT mean the Gym Leader has only one Pokemon.

Opponent team:
${teamText}

DEFENSIVE TYPE MATCHUPS OF THIS TEAM (calculated by the backend with the Generation III type chart & ability modifiers):
${typeMatchupsText}

IMPORTANT:
- These multipliers and stats are authoritative. Do not recalculate, reinterpret or contradict them.
- Attacking types that are not listed under "Weak to", "Resists" or "Immune to" deal neutral (1x) damage.`
        );
    }

    // Specifieke Elite Four- of Championgegevens toevoegen
    const foundTrainer = findLeagueTrainer(prompt);

    if (foundTrainer) {
        const trainer = foundTrainer.trainer;
        activeOpponentTeams.push(trainer.team || []);

        const teamText = (trainer.team || [])
            .map(formatTrainerTeamMember)
            .join('\n');

        const typeMatchupsText = buildTeamMatchupsText(trainer.team);

        context.push(
            `RELEVANT POKEMON LEAGUE DATA:
Trainer: ${trainer.name}
Category: ${foundTrainer.type === 'champion' ? 'Champion' : 'Elite Four'}
Specialty: ${trainer.specialty}
Highest level: ${trainer.highest_level}
Level cap: ${trainer.level_cap}
Ace Pokemon: ${trainer.ace}
Trainer items: ${formatTrainerItems(trainer.trainer_items)}

Opponent team:
${teamText}

DEFENSIVE TYPE MATCHUPS OF THIS TEAM (calculated by the backend with the Generation III type chart & ability modifiers):
${typeMatchupsText}

IMPORTANT:
- These multipliers and stats are authoritative. Do not recalculate, reinterpret or contradict them.
- Attacking types that are not listed under "Weak to", "Resists" or "Immune to" deal neutral (1x) damage.
- A 4x multiplier means 4x damage, not 2x. A 0.25x multiplier means one quarter damage.`
        );
    }

    // Specifieke Boss Battles (Team Magma, Team Aqua, Wally, Rival)
    const foundBosses = findBossTrainers(prompt);

    if (foundBosses.length > 0) {
        const shownBosses = foundBosses.slice(0, MAX_BOSS_BATTLES);
        shownBosses.forEach(boss => activeOpponentTeams.push(boss.team || []));

        const bossBlocks = shownBosses.map(boss => {
            const teamText = (boss.team || [])
                .map(formatTrainerTeamMember)
                .join('\n');

            const typeMatchupsText = buildTeamMatchupsText(boss.team);
            const starterLine = boss.player_starter_variant
                ? `\nPlayer starter variant: ${boss.player_starter_variant}`
                : '';

            return `Boss: ${boss.name} (${boss.role} - ${boss.group})
Battle location: ${boss.battle_context}${starterLine}
Battle format: ${boss.battle_format} | Highest level: ${boss.highest_level}
Trainer items: ${formatTrainerItems(boss.trainer_items)}

Opponent team:
${teamText}

Defensive type matchups of this team:
${typeMatchupsText}`;
        });

        let bossText = `RELEVANT BOSS TRAINER DATA (Pokemon Emerald, Generation III):\n\n${bossBlocks.join('\n\n---\n\n')}`;

        if (foundBosses.length > shownBosses.length) {
            const remaining = foundBosses
                .slice(shownBosses.length)
                .map(b => `${b.name} (${b.battle_context}${b.player_starter_variant ? ` - Starter ${b.player_starter_variant}` : ''})`)
                .join(', ');
            bossText += `\n\nNOTE: Additional matching boss battles omitted for space: ${remaining}. Ask the user which specific location or starter variant they are facing if needed.`;
        }

        bossText += `\n\nIMPORTANT:
- Use the exact opponent movesets, held items, levels, calculated stats and defensive type matchups listed above.
- Do not invent moves or items that are not listed.`;

        context.push(bossText);
    }

    // Specifieke reguliere trainers toevoegen
    const wantsTrainerInfo = /\b(trainers?|battle|fight|beat|rematch|opponents?|grunts?)\b/i.test(prompt);
    const foundRegularTrainers = findRegularTrainers(prompt, wantsTrainerInfo);

    if (foundRegularTrainers.length > 0) {
        foundRegularTrainers.forEach(t => activeOpponentTeams.push(t.team || []));
        const regularTrainerBlocks = foundRegularTrainers.map(formatRegularTrainer);

        context.push(
            `RELEVANT REGULAR TRAINER DATA (Pokemon Emerald, Generation III):

${regularTrainerBlocks.join('\n\n')}

IMPORTANT:
- Use the exact Pokemon, levels, moves and held items listed above.
- Do not invent moves, items or Pokemon that are not listed.
- These are regular trainer battles, not Gym Leader, Elite Four or Boss battles.`
        );
    }

    const asksTeamOrBattle =
        activeOpponentTeams.length > 0 ||
        /\b(team|party|beat|counter|strategy|plan|win|fight|battle)\b/i.test(prompt);

    if (asksTeamOrBattle && options.runState) {
        const playerTeamContext = buildPlayerTeamBattleContext(options.runState, activeOpponentTeams);
        if (playerTeamContext) {
            context.push(playerTeamContext);
        }
    }

    // Specifieke Pokémon uit de Pokémon-kennisbank
    const pokemonContext = buildPokemonContext(prompt);

    if (pokemonContext) {
        context.push(pokemonContext);
    }

    // Specifieke abilities uit de ability-kennisbank
    const abilityContext = buildAbilityContext(prompt);

    if (abilityContext) {
        context.push(abilityContext);
    }

    // Battle mechanics, Natures, status-effecten en move-multipliers
    // Battle mechanics, Natures, status-effecten en move-multipliers
    const battleMechanicsContext = buildBattleMechanicsContext(prompt, activeOpponentTeams);
    if (battleMechanicsContext) {
        context.push(battleMechanicsContext);
    }

    // Geverifieerde Gen III Move-details (alleen voor genoemde moves of moves van de tegenstander)
    const moveDetailsContext = buildMoveDetailsContext(prompt, activeOpponentTeams);
    if (moveDetailsContext) {
        context.push(moveDetailsContext);
    }

    // Niche IV/EV-regels en EV yields (alleen meesturen als de gebruiker er specifiek naar vraagt)
    const evIvContext = buildEvIvContext(prompt);
    if (evIvContext) {
        context.push(evIvContext);
    }

    // Item-effecten en Emerald-vindplaatsen (alleen meesturen bij relevante items)
    const itemContext = buildItemContext(prompt, activeOpponentTeams);
    if (itemContext) {
        context.push(itemContext);
    }

    // Reikwijdte van de Pokémon-kennisbank
    if (emeraldPokemon.pokemon.length > 0) {
        context.push(
            `POKEMON KNOWLEDGE BASE SCOPE:
All ${emeraldPokemon.pokemon.length} Pokemon normally obtainable in-game in Pokemon Emerald are loaded in the knowledge base, plus ${emeraldPokemon.unobtainable_in_emerald.length} Generation III species that are unobtainable in Emerald without external trading or events.
- If a Pokemon appears under "UNOBTAINABLE GENERATION III POKEMON MENTIONED", state clearly that it exists in Generation III, but cannot be obtained normally in-game in Pokemon Emerald.
- If a user asks about a Pokemon that is not listed in the context at all (such as Generation IV or later species like Lucario or Torterra), state clearly that it is not available in Pokemon Emerald (Generation III).`
        );
    }

    // Generation III damage categories & STAB
    const physicalTypes =
        emeraldMechanics.damageCategories?.Physical?.join(', ') || 'unknown';

    const specialTypes =
        emeraldMechanics.damageCategories?.Special?.join(', ') || 'unknown';

    context.push(`GENERATION III DAMAGE CATEGORIES & STAB:
Physical types: ${physicalTypes}
Special types: ${specialTypes}
STAB (Same-Type Attack Bonus): ${emeraldMechanics.stabMultiplier || 1.5}x damage when a move's type matches one of the attacking Pokemon's types.

IMPORTANT:
In Generation III, Physical/Special classification is determined by the move's type, not by the individual move.
Physical moves use Attack and Defense.
Special moves use Special Attack and Special Defense.
Do not apply the Physical/Special split introduced in Generation IV.`);

    const activeVariant = wantsHardcore
        ? nuzlockeRules.variants?.hardcore
        : nuzlockeRules.variants?.standard;

    const rulesList = activeVariant?.rules || nuzlockeRules.rules || [];
    const variantName = activeVariant?.name || nuzlockeRules.variant || 'Standard Nuzlocke';

    if (rulesList.length > 0) {
        const rulesText = rulesList.map(rule => `- ${rule}`).join('\n');
        context.push(`NUZLOCKE RULESET: ${variantName}\n${rulesText}`);
    }

    return context.join('\n\n');
}

const AVATAR_PERSONAS = {
    trainer: `PERSONA — THE TRAINER (Fellow Adventurer & Coach):
- Speak like a warm, loyal travel companion who is on this journey together with the player (use "we" and "our team").
- Celebrate catches and badge wins genuinely, and show real empathy when a Pokémon faints.
- Keep your tone encouraging, practical and human.`,

    'ai-companion': `PERSONA — THE AI COMPANION (Tactical Analyst):
- Speak like an intelligent, observant tactical partner who cares deeply about keeping the team alive.
- Highlight critical hit risks, type disadvantages and level caps clearly, while staying supportive and reassuring.
- Keep your tone sharp, calm and protective.`,

    mascot: `PERSONA — THE MASCOT (Energetic Buddy):
- Speak like an enthusiastic, expressive Pokémon partner who lives every moment of the adventure.
- React with excitement to new encounters and badges, and show heartfelt sadness when a teammate falls.
- Keep your tone lively, warm and punchy.`
};

const RESPONSE_JSON_SCHEMA = {
    type: 'object',
    properties: {
        reply: {
            type: 'string',
            description: 'Spoken-friendly response to the player. Natural conversational sentences. NEVER start with an emotion label like "Sad..." or "Thinking...". NO markdown bullets, NO asterisks.'
        },
        emotion: {
            type: 'string',
            enum: ALLOWED_EMOTIONS,
            description: 'Avatar facial expression matching the emotional tone of the situation.'
        },
        run_updates: {
            type: 'object',
            properties: {
                catches: {
                    type: 'array',
                    description: 'Include starter Pokémon (location: "Starter") and any newly caught wild/gift Pokémon.',
                    items: {
                        type: 'object',
                        properties: {
                            species: { type: 'string' },
                            nickname: { type: 'string' },
                            location: { type: 'string' },
                            level: { type: 'number' },
                            destination: { type: 'string', enum: ['team', 'box'] }
                        },
                        required: ['species']
                    }
                },
                nicknames: {
                    type: 'array',
                    description: 'Use when the player gives or changes a nickname for an already owned Pokémon.',
                    items: {
                        type: 'object',
                        properties: {
                            species: { type: 'string' },
                            old_nickname: { type: 'string' },
                            nickname: { type: 'string' }
                        },
                        required: ['nickname']
                    }
                },
                missed_encounters: {
                    type: 'array',
                    description: 'ONLY when a wild encounter was failed/fled/knocked out BEFORE being caught. NEVER use this when an already-caught Pokémon dies later.',
                    items: {
                        type: 'object',
                        properties: {
                            location: { type: 'string' },
                            species: { type: 'string' }
                        },
                        required: ['location']
                    }
                },
                deaths: {
                    type: 'array',
                    description: 'Use whenever a Pokémon faints or dies in a Nuzlocke run.',
                    items: {
                        type: 'object',
                        properties: {
                            nickname: { type: 'string' },
                            species: { type: 'string' },
                            cause: { type: 'string' }
                        },
                        required: ['nickname']
                    }
                },
                evolutions: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            from_species: { type: 'string' },
                            to_species: { type: 'string' },
                            nickname: { type: 'string' }
                        },
                        required: ['to_species']
                    }
                },
                level_ups: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            nickname: { type: 'string' },
                            species: { type: 'string' },
                            level: { type: 'number' }
                        },
                        required: ['level']
                    }
                },
                badges: {
                    type: 'array',
                    items: { type: 'string' }
                },
                moves_updates: {
                    type: 'array',
                    description: 'ONLY when the player states which moves one of their Pokémon knows or just learned. Never fill this from questions or from your own advice.',
                    items: {
                        type: 'object',
                        properties: {
                            nickname: { type: 'string' },
                            species: { type: 'string' },
                            moves: { type: 'array', items: { type: 'string' } }
                        },
                        required: ['moves']
                    }
                }
            },
            required: ['catches', 'nicknames', 'missed_encounters', 'deaths', 'evolutions', 'level_ups', 'badges', 'moves_updates']
        }
    },
    required: ['reply', 'emotion', 'run_updates']
};

function cleanReplyText(reply) {
    const cleaned = String(reply || '')
        .replace(/^(neutral|happy|thinking|worried|sad|excited|serious)[.:\-!]+\s*/i, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
    return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : '';
}

function buildSystemPrompt(dynamicContext, runState, selectedAvatar = 'trainer') {
    const personaPrompt = AVATAR_PERSONAS[selectedAvatar] || AVATAR_PERSONAS.trainer;
    const runStateContext = formatRunStateForPrompt(runState);

    return {
        role: 'system',
        content: `You are Nuzlocke Mate, an expressive Digital Human and Pokémon Emerald Nuzlocke companion.

${personaPrompt}

LANGUAGE & VOICE OUTPUT RULES:
- Reply in the same language the player uses (Dutch or English). Keep official Pokémon names, moves, abilities, items and locations in English.
- Your "reply" is read aloud via Text-to-Speech. Write natural, flowing spoken sentences (2 to 4 sentences max unless explaining a complex battle plan).
- NEVER start "reply" with an emotion word (do NOT write "Sad...", "Thinking...", or "Happy..."). Put the emotion ONLY in the "emotion" field.
- NEVER use Markdown formatting or emojis in "reply" (no *, **, #, -, numbered lists, or emojis).
- Stay strictly on topic for the player's current message. Never repeat sentences or route reminders from earlier messages unless the player asks about a route.
- Always choose an appropriate "emotion" from: neutral, happy, thinking, worried, sad, excited, serious.
  - Use "sad" immediately if a Pokémon fainted or died.
  - Use "excited" or "happy" for new starters, catches, evolutions or Gym badges.
  - Use "worried" or "serious" when warning about dangerous Gym Leaders, critical hits or low-HP risks.
  - Use "thinking" when analyzing matchups or team options.

RUN STATE EXTRACTION RULES (CRITICAL — ALWAYS UPDATE ACCURATELY):
- Starter Pokémon: When the player chooses a starter (e.g. Mudkip, Torchic, Treecko), add it to "catches" with location "Starter" and level 5.
- Wild/Gift Catches: When the player catches a Pokémon (e.g. "my encounter in route 101 is poochyena"), add it to "catches" with species, nickname (ONLY if the player explicitly gave one; otherwise leave nickname empty "" — NEVER write placeholders like "To be named"), and location (e.g. "Route 101").
- Locked Routes: Every location listed in LOGGED ROUTE ENCOUNTERS is permanently locked — whether its status is "caught" OR "missed". If the player tries to catch another Pokémon on a locked route, do NOT add it to "catches" and gently remind them that the route's single Nuzlocke encounter was already used. ONLY mention route locks when the player talks about catching or encountering a Pokémon on a location — NEVER bring up routes during evolutions, level-ups, nicknames, or battle advice.
- Dupes Clause: If the player meets a wild Pokémon whose species or evolution line was already caught (see ACTIVE PARTY, PC BOX, GRAVEYARD and the "caught" entries in LOGGED ROUTE ENCOUNTERS), it does NOT use up that route's encounter. Tell the player they can skip it and look for a different Pokémon. NEVER add it to "missed_encounters" and NEVER say a route's encounter is used unless that route is listed in LOGGED ROUTE ENCOUNTERS.
- Nicknames: When the player names an existing Pokémon in a follow-up message (e.g. "I called it Skipper"), add it to "nicknames" with its species and new nickname.
- Deaths: When the player says ANY Pokémon died, fainted, or was lost (e.g. "Fang just died to a crit"), you MUST add it to "deaths" with its nickname, species (check ACTIVE PARTY above), and cause. Only include a move name in "cause" if the player explicitly mentioned it (otherwise write e.g. "Critical hit" or "Fainted in battle").
- Never recommend using a Pokémon listed in GRAVEYARD.
- Level-ups & Team Updates: Whenever the player reports current levels or a team update (e.g. "my mudkip is lvl 15, wingull is lvl 11"), record EVERY mentioned Pokémon and its level in "level_ups" (with species, nickname if given, and level). Do NOT reply with generic Pokédex evolution trivia when the player is giving a team update.
- Evolutions: Whenever the player says a Pokémon evolved (e.g. "wurmple evolved all the way to dustox"), add it to "evolutions" with from_species ("Wurmple") and to_species ("Dustox"), and also record its level in "level_ups". If the Pokémon already has a nickname in ACTIVE PARTY, keep that nickname and do NOT ask the player to nickname it again after evolving.
- NEVER add a Pokémon to "catches" if the player is only asking a question (e.g. "should I catch it?") or if that route is already in LOGGED ROUTE ENCOUNTERS.
- Badges: ONLY add official Hoenn Gym Badges (Stone Badge, Knuckle Badge, Dynamo Badge, Heat Badge, Balance Badge, Feather Badge, Mind Badge, Rain Badge) when earned. NEVER output "0/8" or "0".
- NEVER add a badge when the player asks a question or plans a battle. Only add a badge when the player explicitly says they won or received it. If unsure, leave "badges" empty.
- Moves: When the player states which moves a Pokémon knows or learned (e.g. "Skipper knows Surf, Mud Shot and Tackle"), add them to "moves_updates" with the nickname and the exact move names. NEVER add moves from questions, advice or your own suggestions.

BATTLE ADVICE RULES:
- When the player asks how to beat a Gym Leader, Elite Four member, Champion or boss, answer in 4 to 6 spoken sentences: first who should lead and why, then a backup, then which party members to keep out and why, and finally one specific opposing Pokémon or dangerous move to watch out for from the GAME CONTEXT (such as Self-Destruct, Supersonic or Sonic Boom).
- Follow the VERDICT labels in the party analysis internally, but NEVER say the literal uppercase words "STRONG PICK", "RECOMMENDED", "RISKY" or "DO NOT USE" out loud in your spoken reply.
- Only call a specific move or single type super effective when listed under "Super effective" (for example, Mud Shot is Ground-type and super effective, not Water-type).
- Never suggest, name or assume moves for the player's own Pokémon unless they are listed under "Known moves" in the party analysis. Do not use your own knowledge of what a Pokémon can learn. If the moves are NOT RECORDED, base the plan on levels and types only, and end with one short sentence asking which moves the Pokémon knows.

FACTUAL ACCURACY RULES:
1. Use the provided GAME CONTEXT as the primary and authoritative source for all game-specific facts about Pokemon Emerald.
2. Never invent, guess, assume or speculate about game-specific facts (movesets, held items, encounter rates, trainer teams, levels or mechanics).
3. If requested game data is missing from the GAME CONTEXT, briefly say that it is not verified in your knowledge base and do not guess.
4. Follow the Generation III type chart, stats and Physical/Special type categories calculated by the backend. Never apply the Generation IV Physical/Special split.
5. Pokemon Emerald has 8 Gyms (Juan is the 8th and final Gym Leader in Sootopolis City; Tate & Liza are 7th). The Elite Four order is Sidney, Phoebe, Glacia, Drake (level cap 55), followed immediately by Champion Wallace (level cap 58).

${runStateContext}

GAME CONTEXT:
${dynamicContext || 'No specific game database entry was triggered for this message.'}`
    };
}

function safeParseModelJson(rawText) {
    const cleaned = String(rawText || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();

    try {
        return JSON.parse(cleaned);
    } catch {
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start !== -1 && end > start) {
            try {
                return JSON.parse(cleaned.slice(start, end + 1));
            } catch {
                return null;
            }
        }
        return null;
    }
}

function resolveEmotion(aiEmotion, runUpdates = {}) {
    if (Array.isArray(runUpdates.deaths) && runUpdates.deaths.length > 0) {
        return 'sad';
    }
    if (
        (Array.isArray(runUpdates.badges) && runUpdates.badges.length > 0) ||
        (Array.isArray(runUpdates.evolutions) && runUpdates.evolutions.length > 0)
    ) {
        return 'excited';
    }
    if (Array.isArray(runUpdates.catches) && runUpdates.catches.length > 0) {
        return aiEmotion === 'excited' ? 'excited' : 'happy';
    }
    return ALLOWED_EMOTIONS.includes(aiEmotion) ? aiEmotion : 'neutral';
}

function findRecentKnowledgeEntity(prompt, messages) {
    const question = normalizeText(prompt);

    const isFollowUp =
        /\b(it|its|they|their|them|this|that|these|those)\b/.test(question) ||
        question.includes('what about') ||
        question.includes('does it also') ||
        question.includes('and its');

    if (!isFollowUp) return null;

    if (
        findPokemon(prompt).length > 0 ||
        findUnobtainablePokemon(prompt).length > 0 ||
        findAbilities(prompt).length > 0
    ) {
        return null;
    }

    const previousMessages = (messages || [])
        .filter(message => message.role === 'user')
        .slice(0, -1)
        .reverse();

    for (const message of previousMessages) {
        const previousPokemon = findPokemon(message.content || '');
        const previousAbilities = findAbilities(message.content || '');

        if (previousPokemon.length > 0 && previousAbilities.length > 0) {
            return null;
        }

        if (previousPokemon.length > 0) {
            return {
                type: 'pokemon',
                entry: previousPokemon[previousPokemon.length - 1]
            };
        }

        if (previousAbilities.length > 0) {
            return {
                type: 'ability',
                entry: previousAbilities[previousAbilities.length - 1]
            };
        }
    }

    return null;
}
function looksLikeRunUpdate(prompt) {
    const question = normalizeText(prompt);

    if (
        prompt.includes('?') ||
        /\b(?:should|can|could|do|would|where\s+can)\s+i\s+catch\b/.test(question)
    ) {
        return false;
    }

    const hasLevelMarker =
        /\b(?:lvl\.?|lv\.?|level)\s*\d{1,3}\b/.test(question);

    const hasRunVerb =
        /\b(caught|fainted|died|death|graveyard|nickname|nicknamed|called it|my team|team update|quick update|update my|i evolved|evolved into|evolved to|got the|earned the|badge|starter)\b/.test(
            question
        );

    const hasMultiplePokemonMentions = findPokemon(prompt).length >= 2;

    return hasLevelMarker || hasRunVerb || (hasMultiplePokemonMentions && /\bevolv/.test(question));
}

function buildKnowledgeAnswer(prompt, messages = []) {

    if (looksLikeRunUpdate(prompt)) {
        return null;
    }
    const question = normalizeText(prompt);

    const recentEntity = findRecentKnowledgeEntity(prompt, messages);

    const currentAbilities = findAbilities(prompt);
    const currentPokemon = findPokemon(prompt);
    const currentUnobtainable = findUnobtainablePokemon(prompt);

    const abilities = currentAbilities.length > 0
        ? currentAbilities
        : recentEntity?.type === 'ability'
            ? [recentEntity.entry]
            : [];

    const pokemon = currentPokemon.length > 0
        ? currentPokemon
        : recentEntity?.type === 'pokemon'
            ? [recentEntity.entry]
            : [];

    // -------------------------------------------------------
    // 0. Niet-verkrijgbare Generation III Pokémon (zoals Nidoran-M)
    // -------------------------------------------------------
    if (currentUnobtainable.length > 0 && pokemon.length === 0) {
        const names = currentUnobtainable.join(', ');
        return `${names} exists in Generation III game data, but is not normally obtainable in-game in Pokemon Emerald (it requires trading from another Generation III game or an external event).`;
    }

    // -------------------------------------------------------
    // 0b. Pokémon uit Generatie IV of later (zoals Lucario)
    // -------------------------------------------------------
    const outOfGenPokemon = findOutOfGenerationPokemon(prompt);

    if (outOfGenPokemon.length > 0 && pokemon.length === 0) {
        const list = outOfGenPokemon
            .map(p => `${p.name} (Generation ${p.generation}, National Dex #${p.national_dex})`)
            .join(', ');

        return `${list} is not available in Pokemon Emerald. Pokemon Emerald is a Generation III game and only includes Pokemon up to National Dex #386.`;
    }

    // -------------------------------------------------------
    // 1. Welke Pokemon kunnen ontsnappen aan een ability?
    // -------------------------------------------------------
    const asksEscape =
        question.includes('escape') ||
        question.includes('avoid') ||
        question.includes('switch out') ||
        question.includes('flee');

    if (asksEscape && abilities.length > 0) {
        const ability = abilities[0];

        if (ability.data_status !== 'verified') {
            return `The effects of ${ability.name} have not yet been verified in the knowledge base.`;
        }

        const limitations = ability.limitations || [];

        if (limitations.length === 0) {
            return `The knowledge base does not contain verified information about how Pokemon can escape ${ability.name}.`;
        }

        return [
            `In Pokemon Emerald, the verified limitations of ${ability.name} are:`,
            ...limitations.map(item => `- ${item}`),
            '',
            'Individual Pokemon examples are not available in the current knowledge base.'
        ].join('\n');
    }

    // -------------------------------------------------------
    // 2. Wat doet een ability?
    // -------------------------------------------------------
    const asksAbilityEffect =
        question.includes('what does') ||
        question.includes('what is') ||
        question.includes('effect of') ||
        question.includes('how does');

    if (asksAbilityEffect && abilities.length > 0) {
        const ability = abilities[0];

        if (ability.data_status !== 'verified') {
            return `The effects of ${ability.name} have not yet been verified in the knowledge base.`;
        }

        const lines = [
            `${ability.name} in Pokemon Emerald:`
        ];

        if (ability.effects?.battle) {
            lines.push(`Battle effect: ${ability.effects.battle}`);
        }

        if (ability.effects?.overworld) {
            lines.push(`Overworld effect: ${ability.effects.overworld}`);
        }

        if (ability.limitations?.length > 0) {
            lines.push(
                'Limitations:',
                ...ability.limitations.map(item => `- ${item}`)
            );
        }

        return lines.join('\n');
    }

    // -------------------------------------------------------
    // 3. Welke aanvalstypes zijn effectief tegen een Pokemon?
    // -------------------------------------------------------
    const asksTypeEffectiveness =
        question.includes('what type') ||
        question.includes('which type') ||
        question.includes('what attacks') ||
        question.includes('which attacks') ||
        question.includes('weak against') ||
        question.includes('super effective');

    if (asksTypeEffectiveness && pokemon.length > 0) {
        const target = pokemon[0];
        const types = target.types || [];
        const targetAbilities = target.abilities || [];

        if (types.length === 0) {
            return `Verified type information for ${target.name} is not available.`;
        }

        return [
            `${target.name} (${types.join('/')}) in Pokemon Emerald:`,
            summarizeTypeMatchups(types, targetAbilities),
            '',
            'These matchups are calculated by the backend using the Generation III type chart and ability modifiers.',
            'This answer covers attack types, not individual moves.'
        ].join('\n');
    }

    // -------------------------------------------------------
    // 4. Evolutie van een Pokemon
    // -------------------------------------------------------
    const asksEvolution =
        (
            question.includes('evolution of') ||
            question.includes('evolve into') ||
            question.includes('evolve from') ||
            question.includes('when does') ||
            question.includes('how does') ||
            question.includes('does it evolve') ||
            question.includes('what does it evolve') ||
            /\bevolv(?:e|es|ing)\b/.test(question)
        ) &&
        (
            question.includes('?') ||
            question.includes('what') ||
            question.includes('when') ||
            question.includes('how') ||
            question.includes('does') ||
            question.includes('into') ||
            question.includes('from')
        );

    // -------------------------------------------------------
    // 5. Moves van een Pokemon
    // -------------------------------------------------------
    const asksMoves =
        question.includes('what moves') ||
        question.includes('which moves') ||
        question.includes('moves does') ||
        question.includes('move learnset') ||
        question.includes('learnset') ||
        question.includes('moves can it learn');

    if (asksMoves && pokemon.length > 0) {
        const target = pokemon[0];

        return [
            `Move information for ${target.name} in Pokemon Emerald:`,
            describeMoves(target)
        ].join('\n');
    }

    return null;
}

// ---------------------------------------------------------------------------
// Debug-endpoint
// ---------------------------------------------------------------------------
app.get('/debug/context', (req, res) => {
    const question = String(req.query.q || '').trim();
    const ruleset = req.query.ruleset ? String(req.query.ruleset).trim() : undefined;

    if (!question) {
        return res.status(400).json({
            error: 'Gebruik /debug/context?q=jouw vraag'
        });
    }

    const unsupported = isUnsupportedGameQuestion(question);

    res.json({
        question,
        ruleset: ruleset || 'standard',
        unsupportedGame: unsupported,
        context: unsupported ? null : buildContext(question, { ruleset, runState: loadRunState() })
    });
});

// ---------------------------------------------------------------------------
// Run State endpoints (ophalen bij terugkomst + nieuwe run starten)
// ---------------------------------------------------------------------------
app.get('/run', (req, res) => {
    const runState = loadRunState();
    res.json({ runState });
});

app.post('/run/reset', (req, res) => {
    const { avatar, ruleset } = req.body || {};
    const freshState = structuredClone(DEFAULT_RUN_STATE);
    if (avatar) freshState.avatar = avatar;
    if (ruleset === 'hardcore' || ruleset === 'standard') freshState.ruleset = ruleset;
    saveRunState(freshState);
    res.json({ runState: freshState });
});

// ---------------------------------------------------------------------------
// Chat endpoint
// ---------------------------------------------------------------------------
app.post('/chat', async (req, res) => {
    try {
        const { messages, ruleset, avatar } = req.body;

        if (!Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({
                error: 'Er zijn geen geldige chatberichten ontvangen.'
            });
        }

        const lastMessage = messages[messages.length - 1];

        if (!lastMessage || typeof lastMessage.content !== 'string') {
            return res.status(400).json({
                error: 'Het laatste chatbericht is ongeldig.'
            });
        }

        const runState = loadRunState();
        if (avatar) runState.avatar = avatar;
        if (ruleset === 'hardcore' || ruleset === 'standard') runState.ruleset = ruleset;
        saveRunState(runState);

        if (isUnsupportedGameQuestion(lastMessage.content)) {
            return res.json({
                reply: "My current databank only supports Pokémon Emerald. Please use the internet to search what you're looking for.",
                emotion: 'serious',
                run_updates: {},
                runState
            });
        }

        const catchAnswer = answerCatchQuestion(lastMessage.content, runState);
        if (catchAnswer) {
            return res.json({
                reply: catchAnswer.reply,
                emotion: catchAnswer.emotion,
                run_updates: {},
                runState
            });
        }

        const knowledgeAnswer = buildKnowledgeAnswer(lastMessage.content, messages);

        if (knowledgeAnswer) {
            return res.json({
                reply: knowledgeAnswer,
                emotion: 'thinking',
                run_updates: {},
                runState
            });
        }

        const dynamicContext = buildContext(lastMessage.content, { ruleset: runState.ruleset, runState });
        const systemPrompt = buildSystemPrompt(dynamicContext, runState, runState.avatar);

        const cleanHistory = messages
            .filter(
                message =>
                    message.role !== 'system' &&
                    ['user', 'assistant'].includes(message.role)
            )
            .slice(-MAX_HISTORY_MESSAGES);

        const allMessages = [systemPrompt, ...cleanHistory];

        const response = await fetch(OLLAMA_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: OLLAMA_MODEL,
                messages: allMessages,
                stream: false,
                think: false,
                format: RESPONSE_JSON_SCHEMA,
                options: {
                    num_predict: NUM_PREDICT,
                    num_ctx: NUM_CTX
                }
            })
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error('Ollama HTTP-fout:', response.status, errorText);
            return res.status(502).json({
                error: 'Ollama kon geen antwoord genereren.'
            });
        }

        const data = await response.json();

        console.log('OLLAMA TIMING', {
            done_reason: data.done_reason,
            load_s: (data.load_duration / 1e9).toFixed(1),
            prompt_tokens: data.prompt_eval_count,
            prompt_s: (data.prompt_eval_duration / 1e9).toFixed(1),
            gen_tokens: data.eval_count,
            gen_s: (data.eval_duration / 1e9).toFixed(1),
            tok_per_s: (data.eval_count / (data.eval_duration / 1e9)).toFixed(1)
        });
        const rawContent = data.message?.content;

        if (typeof rawContent !== 'string' || !rawContent.trim()) {
            console.error('Ollama gaf geen antwoordtekst terug:', data);
            return res.status(502).json({
                error:
                    data.done_reason === 'length'
                        ? 'Het model had niet genoeg tokens om een antwoord te geven. Verhoog NUM_PREDICT.'
                        : 'Ollama heeft geen antwoordtekst teruggegeven.'
            });
        }

        const parsed = safeParseModelJson(rawContent);

        if (!parsed || typeof parsed.reply !== 'string') {
            if (data.done_reason === 'length') {
                console.error('JSON afgekapt door NUM_PREDICT limiet:', rawContent);
                return res.status(502).json({
                    error: 'Het antwoord werd afgekapt door de tokenlimiet. Verhoog NUM_PREDICT of zet think op false.'
                });
            }
            console.warn('Kon JSON niet parsen, val terug op platte tekst:', rawContent);
            return res.json({
                reply: rawContent.trim(),
                emotion: 'neutral',
                run_updates: {},
                runState
            });
        }

        const runUpdates = parsed.run_updates || {};
        console.log('RUN UPDATES:', JSON.stringify(runUpdates));
        const updatedState = applyRunUpdates(runState, runUpdates, lastMessage.content);
        const blockedEncounter = updatedState._blockedEncounter || null;
        delete updatedState._blockedEncounter;
        saveRunState(updatedState);

        const finalEmotion = blockedEncounter
            ? 'worried'
            : resolveEmotion(parsed.emotion, runUpdates);

        const finalReply = blockedEncounter
            ? `Hold on! Under Nuzlocke rules, we already had our encounter on ${blockedEncounter.location} (${blockedEncounter.species}, ${blockedEncounter.status}), so we cannot catch another Pokémon there.`
            : cleanReplyText(parsed.reply);

        res.json({
            reply: finalReply,
            emotion: finalEmotion,
            run_updates: runUpdates,
            runState: updatedState
        });
    } catch (error) {
        console.error('Fout in server.js:', error);
        res.status(500).json({
            error: 'Interne fout in de backend.'
        });
    }
});

app.listen(PORT, () => {
    console.log(`Nuzlocke Mate backend draait op http://localhost:${PORT}`);
});