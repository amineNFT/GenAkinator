# GenLayer Genie

**A trustless Akinator-style guessing game where the "genie" is a multi-validator AI consensus running on the GenLayer protocol.**

## What it is

You think of a character, object, animal, or place. The Genie — actually a swarm of independent LLM validators running inside a GenLayer Intelligent Contract — asks you yes/no questions one round at a time, and every question (and the final guess) is the result of a multi-validator equivalence-principle consensus. No single AI can hijack the game; the validators must agree on the next move before the contract advances.

The default network is **GenLayer StudioNet** because it reaches consensus fast enough for an interactive game. **Bradbury** is also supported but rounds may take longer there — that's why Studio is the default.

## How a round works

1. You start a game with a category (e.g. `person`, `animal`, `object`, `place`).
2. The contract runs an LLM prompt across N validators. Each validator independently proposes the next question (or, if confident enough, a final guess).
3. The equivalence principle checks that all validators agree on the *action type* (ask vs. guess). If they agree, the leader's question/guess is recorded and the round ends.
4. You answer `yes` / `no` / `probably` / `unknown`. The contract submits a new transaction; validators re-run on the updated history; consensus produces the next question.
5. Repeat until the Genie guesses, or until the round limit (default 20) is reached.

## Project layout

```
genlayer-genie/
├── contracts/
│   └── genie.py            # Intelligent Contract (the Genie itself)
├── scripts/
│   ├── gl_deploy.mjs       # deploys genie.py to StudioNet
│   └── gl_play.mjs         # start_game / submit_answer / get_state
├── static/
│   └── index.html          # frontend
├── app.py                  # Flask backend
├── requirements.txt
├── package.json
├── .env.example
└── README.md
```

## Local setup

### 1. Install Python deps

```powershell
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
```

### 2. Install Node deps (genlayer-js SDK)

```powershell
npm install
```

Requires Node >= 18.

### 3. Configure env

Copy `.env.example` to `.env` and fill in:

```
GENLAYER_PRIVATE_KEY=0x...        # any StudioNet-funded key
GENLAYER_NETWORK=studionet
GENIE_CONTRACT_ADDRESS=           # leave empty until you deploy
```

### 4. Deploy the contract

```powershell
node scripts/gl_deploy.mjs
```

The script prints the deployed address — paste it into `.env` as `GENIE_CONTRACT_ADDRESS`.

### 5. Run the app

```powershell
python app.py
```

Open http://localhost:5000.

## Networks

| Network    | Why                                                            |
|------------|----------------------------------------------------------------|
| StudioNet  | **Default.** Fast consensus, ideal for the per-round game loop. |
| Bradbury   | Public testnet. Slower consensus, but fully decentralized.      |

You can switch by setting `GENLAYER_NETWORK` in `.env`. The deploy script and play script both honor the same env var.

## Why this needs GenLayer (not just an LLM)

A normal Akinator app trusts a single backend AI. With GenLayer, **multiple validator nodes independently run the same prompt** and must reach consensus on the next move via the equivalence principle. This means:

- No single LLM provider can rig the game.
- The full Q&A history is on-chain and auditable.
- Future validator changes (different models, different temperatures) cannot retroactively change a finalized game's outcome.

## License

MIT
