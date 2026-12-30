# 2. 技術構成

- **フロントエンド**: React + TypeScript + Vite + Tailwind CSS
- **地図描画**: SVG Voronoi ベース（d3-delaunay）
- **状態管理**: Zustand
- **シミュレーションコア**: 純粋な TypeScript モジュール（React 非依存）
- **ディレクトリ構造**:
  ```
  prototype/src/
  ├── app/        # UI 層（components, stores）
  ├── cli/        # CLI モード（headless 実行）
  └── sim/        # シミュレーション層（types, tick, selectors, worldgen, rng）
  ```
- **パスエイリアス**: `@sim/*` → `prototype/src/sim/*`、`@/*` → `prototype/src/*`

### 2.1 コア関数

```ts
function tick(input: TickInput): TickResult
```

- `Math.random()` 不使用。すべての乱数は seed 付き RNG 経由
- tick は純粋関数。副作用なし
- `TickContext` はイミュータブルに更新される

### 2.2 CLI モード

ブラウザなしでシミュレーションを headless 実行できる。

```bash
cd prototype
npm run cli -- --seed <seed> [--years <n> | --weeks <n>] [--integrity-per-system] [--json]
```

その他に以下のフラグも利用できる（完全な一覧は `--help` を参照）：`--config <json>`（`defaultConfig` のキーを上書き）、`--dump-world`、`--digest`、`--report`、`--report-snapshot`、`--preset`、`--locale`、`--perf`、`--debug`、`--help`。

v0.69: 未知のフラグ、値の欠落、整数でない回数はエラー（exit 1）にする。打ち間違えたゲートのコマンドが成功に見えるのを防ぐためである。`--json`・`--digest`・`--report -` はどれも stdout を専有するので、同時に指定できない。

`--json` は 1 行 1 オブジェクトの NDJSON を出力する。行の種類は `kind` で見分ける。`tick` は全 tick を 1 行ずつ（イベントの無い週も含む。第 48 週だけ `decisions` が付く）、`perf` は `--perf` 指定時のみ、`summary` は最終行で合計だけを持ち、イベントは繰り返さない。

コーディングエージェントがバグ検出・動作確認に利用することを想定している。

`--debug` フラグを追加すると `config.debug = true` で動作し、以下が変化する：

- **イベント出力（stdout）にエンティティ ID を付記**：`PERSON_DIED: Irmela has died at age 35. [pe-42, h-3, c-0]`
- **構造化デバッグログを stderr に出力**：`[DEBUG:TAG] key=value ...` 形式（SUCCESSION / BIRTH / MARRIAGE / HOUSE_SPLIT / HOUSE_EXTINCT / INTEGRITY / YEAR）。タグ単位で `rg` による機械的抽出が可能
- **IntegrityCheck 違反が非致死的**：例外の代わりに `[DEBUG:INTEGRITY] error=...` として stderr に出力し、シミュレーションを継続する

---

