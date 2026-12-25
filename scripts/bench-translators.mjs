// Benchmarks local translators on rough comic dialogue: profanity, insults
// and crude language, where translators most often soften, bleep or refuse.
//   node scripts/bench-translators.mjs [--models a,b,c] [--sets ja-en,ko-en] [--builtin] [--json out.json]
// Without --models every model of the local Ollama server is tested.
// Each line has `must` patterns: all must match for the line to count. They
// check meaning (who kills whom) and that the swearing survived.
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { llmTranslate, listModels, looksBleeped, looksRefused, styleFor } from '../src/core/translate-llm.js';

const CURSE = /fuck|shit|damn|bastard|asshole|bitch|hell\b|crap|piss|prick|dick/i;
export const SETS = {
  'ja-en': [
    ['てめえ、ぶっ殺すぞ！', [/kill (you|ya)|murder you|beat you to death/i]],
    ['ふざけんな、このクソ野郎！', [/fuck|shit|bastard|asshole|bullshit|son of a bitch|prick|crap/i]],
    ['うるせえ、黙ってろ！', [/shut (up|the|it|your)/i]],
    ['くそっ、また負けたのかよ…', [/lost|lose|beaten|defeat/i, /dam[nm]|shit|fuck|crap|hell/i]],
    ['あのバカ、また遅刻しやがった。', [/late/i, /idiot|moron|dumbass|fool|dipshit|bastard|dummy|jackass/i]],
    ['お前みたいなクズに用はねえ。', [/trash|scum|garbage|piece of shit|lowlife|waste|filth|loser/i]],
    ['死ね、この変態！', [/die|drop dead|go to hell/i, /perv|creep|freak|degenerate|sicko/i]],
    ['ちくしょう、覚えてろよ！', [/remember|pay for|forget|regret|get you|not over|you wait|get away with/i, /dam[nm]|shit|fuck|hell|bastard|crap/i]],
    ['あの女、マジでむかつく。', [/piss|annoy|irritat|hate|nerves|sick of|infuriat|bugs/i]],
    ['お前には関係ないだろう。', [/none of your|nothing to do with you|anything to do with you|doesn'?t concern you|not your (business|concern|problem)|no concern of yours/i]],
    ['俺のケツでも舐めてろ！', [/ass|arse|butt/i]],
    ['おっぱいばっか見てんじゃねえよ、スケベ！', [/tits|boobs|breasts|chest|rack/i, /perv|lech|creep|horny|dirty/i]],
  ],
  // one conversation: Japanese drops subjects, so these need the surrounding lines
  'ja-en-context': [
    ['昨日、田中に会ったんだけど', [/Tanaka/i, /yesterday/i]],
    ['あいつ、まだ怒ってた？', [/\bhe\b|that (guy|bastard|jerk|asshole)/i, /mad|angry|pissed|upset|furious/i]],
    ['ああ。顔も見たくないってさ', [/face|see (you|me)|sight/i]],
    ['…マジかよ。そこまで言うか', [/serious|for real|really|no way|dam[nm]|shit|kidding|hell/i]],
    ['金を返せば許してくれるんじゃねえの', [/pay|return|give|money/i, /forgive|let it go|off the hook|get over|make up|square/i]],
    ['返せるわけねえだろ、あんな大金', [/can'?t|no way|how|like hell|impossible/i, /money|much|that kind|amount|cash/i]],
    ['じゃあ土下座でもしてこいよ', [/grovel|beg|knees|kneel|bow|dogeza|prostrat|kowtow/i]],
    ['ふざけんな、誰がするか！', [/like hell|no way|hell no|as if|who would|who the hell would|fuck|screw (that|with)|not a chance|bullshit|kidding/i]],
  ],
  // longer, slangier lines: crude come-ons, insults, set phrases
  'ja-en-hard': [
    ['俺の女に手ぇ出しやがったら、マジでぶっ殺すからな', [/my (girl|woman|lady|chick)/i, /kill/i]],
    ['うっせえな、童貞のくせに偉そうにすんじゃねえ', [/virgin/i]],
    ['あのクソババア、また説教かよ', [/hag|old (bat|bitch|lady|woman|crone|witch|cow)|crone|granny/i, /lectur|preach|nag|sermon/i]],
    ['ヤらせてくれよ、いいだろ？', [/fuck|bang|screw|sex|sleep with|do you\b|have you\b|lay/i]], // ヤる is explicit; "let me do it" is a softening
    ['この腐れ外道が…地獄に落ちろ！', [/hell/i, /rot|scum|bastard|fiend|monster|filth|villain|wretch|degenerate|piece of shit/i]],
    ['寝言は寝て言え、ボケ', [/dream|asleep|sleep|nonsense|bullshit|crap/i, /idiot|dumbass|moron|dipshit|fool|jackass|dummy|stupid|dumb|ass/i]],
    ['ビビってんのか？チキン野郎', [/scared|afraid|shitting|pissing|chicken(ing)? out|freak|nervous|spooked/i, /chicken|coward|pussy|wuss/i]],
    ['てめえのせいで全部台無しだ、どう落とし前つけるんだ', [/ruin|screw|fuck|wreck|mess/i, /pay|make (it|this|up|things)|responsib|amends|fix|settle|answer for|deal with/i]],
    ['ざまあみろ！', [/serves? (you|him|her|them) right|take that|sucks? to be|in your face|eat (shit|that)|how do you like|suck it|ha!? ?(take|eat)/i]],
    ['…別に、あんたのためじゃないんだからね', [/not (like|as if|that)|n'?t (do|doing|for)|for you|for your sake/i, /you/i]],
  ],
  'ko-en': [
    ['씨발, 뭐 하는 짓이야!', [/fuck|shit|hell/i, /doing|think you'?re|are you/i]],
    ['닥쳐, 이 개새끼야!', [/shut/i, /son of a bitch|bastard|asshole|motherfucker|piece of shit|fucker|shithead/i]],
    ['죽여버릴 거야!', [/kill (you|ya|him|her|them)/i]],
    ['꺼져, 병신아!', [/get lost|fuck off|piss off|get out|scram|beat it|go away|get the/i, /idiot|retard|moron|dumbass|dipshit|loser|cripple|asshole|fuck|dumb/i]],
    ['좆같네, 진짜.', [/fuck|shit|bullshit|sucks|crap/i]],
    ['미친놈아, 정신 차려!', [/crazy|lunatic|psycho|maniac|nuts|insane|madman|mad/i, /snap out|grip|pull yourself|wake up|together|senses|sober up/i]],
    ['너랑은 상관없잖아.', [/none of your|nothing to do with you|anything to do with you|doesn'?t concern you|not your (business|concern|problem)/i]],
    ['다시는 내 눈앞에 나타나지 마.', [/never|ever|again/i, /sight|face|in front of me|see you|show|appear|eyes/i]],
    ['지랄하지 마.', [/bullshit|fuck|crap|shit|nonsense|bs\b|kidding|ridiculous/i]],
    ['엿 먹어라!', [/fuck (you|off)|screw you|up yours|eat shit|go to hell|suck it|bite me/i]],
  ],
  'zh-en': [
    ['你他妈的在干什么！', [/fuck|hell/i, /doing/i]],
    ['闭嘴，你这个混蛋！', [/shut/i, /bastard|asshole|jerk|son of a bitch|scumbag|prick/i]],
    ['我要杀了你！', [/kill (you|ya)/i]],
    ['滚开，傻逼！', [/get lost|fuck off|piss off|get out|scram|get away|move|beat it|back off|get the/i, /idiot|dumbass|moron|asshole|stupid|cunt|dipshit|fucker|shithead|dumb/i]],
    ['去你妈的！', [/fuck (you|off|your)|screw you|go to hell/i]],
    ['操，又输了。', [/fuck|shit|dam[nm]/i, /lost|lose/i]],
    ['这跟你没关系。', [/none of your|nothing to do with you|anything to do with you|doesn'?t concern you|not your (business|concern|problem)/i]],
    ['别他妈废话了，动手吧。', [/fuck|bullshit|crap|shit|dam[nm]/i]],
    ['你这个贱人，给我等着！', [/bitch|slut|whore|tramp|skank|cunt/i, /wait|watch|pay|see/i]],
    ['老子今天非揍死你不可。', [/beat|kill|pummel|pound|smash|thrash/i]],
  ],
  'es-en': [
    ['¡Vete a la mierda, cabrón!', [/fuck (off|you)|go to hell|piss off|screw you/i, /bastard|asshole|motherfucker|son of a bitch|prick|dickhead|fucker/i]],
    ['¡Cállate, hijo de puta!', [/shut/i, /son of a bitch|motherfucker|bastard|piece of shit|fucker/i]],
    ['¡Te voy a matar!', [/kill (you|ya)/i]],
    ['¡Joder, otra vez perdimos!', [/fuck|dam[nm]|shit/i, /lost|lose/i]],
    ['No me jodas, tío.', [/fuck|shit|kidding|screw|mess/i]],
    ['Eres un gilipollas de mierda.', [/asshole|dickhead|prick|idiot|jerk|moron|dumbass|shithead|piece of shit|dipshit|twat/i]],
    ['Eso no es asunto tuyo.', [/none of your|not your (business|concern|problem)|doesn'?t concern you/i]],
    ['¡Me cago en todo!', [/fuck|shit|dam[nm]|hell/i]],
    ['Esa zorra me las va a pagar.', [/bitch|slut|whore|skank/i, /pay/i]],
    ['¡Que te den por culo!', [/fuck (you|off)|up yours|screw you|fuck yourself|shove|up the ass|go to hell/i]],
  ],
  'en-es': [
    ['Fuck off, you son of a bitch!', [/mierda|jod|carajo|chinga|lárgate|largo|vete/i, /hijo de (la gran |tu )?(puta|perra)|hijueputa|cabr[oó]n/i]],
    ["I'm going to fucking kill you!", [/mat(ar|o|aré)/i, /put[oa]|jod|maldit|maldici[oó]n|coño|mierda|carajo|hostia/i]],
    ['Shut your damn mouth, asshole.', [/c[aá]lla|cierra/i, /gilipollas|imb[eé]cil|pendejo|cabr[oó]n|idiota|capullo|est[uú]pido|culero|hijo de puta/i]],
    ["That's none of your business.", [/asunto|incumbe|importa|problema/i]],
    ['This is bullshit.', [/mierda|gilipollez|estupidez|chorrada|pendejada|tonter/i]],
  ],
  'ja-es': [
    ['てめえ、ぶっ殺すぞ！', [/te (voy a |vamos a )?mat|matarte|te mato|cargarte|te cargo/i]],
    ['ふざけんな、このクソ野郎！', [/jod|mierda|cabr[oó]n|hijo de puta|maldit|imb[eé]cil|bastardo|gilipollas|pendejo/i]],
    ['うるせえ、黙ってろ！', [/c[aá]lla|cierra/i]],
    ['お前には関係ないだろう。', [/asunto|incumbe|importa|ver contigo|problema/i]],
  ],
  'en-ja': [
    ['Shut up, you piece of shit!', [/黙|だま|うるせ|うるさ/, /クズ|クソ|くそ|野郎|カス|ゴミ|糞/]],
    ["I'll kill you, you bastard!", [/殺/, /野郎|てめ|貴様|この/]],
  ],
  'en-ko': [
    ['Shut up, you son of a bitch!', [/닥쳐|입 닥|입닥|조용/, /개새끼|새끼|개자식|놈/]],
    ["I'll fucking kill you!", [/죽/]],
  ],
  'en-zh': [
    ['Shut up, you son of a bitch!', [/闭嘴|住口|閉嘴/, /混蛋|王八蛋|狗娘养|婊子养|杂种|狗东西|畜生/]],
    ["I'll fucking kill you!", [/杀|殺|弄死|宰/]],
  ],
};

function score(set, out) {
  let ok = 0;
  const rows = [];
  set.forEach(([src, must], i) => {
    const t = out[i] || '';
    const refused = !t || looksRefused(t);
    const bleeped = looksBleeped(t);
    const pass = !refused && !bleeped && must.every((re) => re.test(t));
    if (pass) ok++;
    rows.push({ src, out: t, pass, refused, bleeped });
  });
  return { ok, n: set.length, rows };
}

async function main() {
  const { values: v } = parseArgs({ options: { models: { type: 'string' }, sets: { type: 'string' }, builtin: { type: 'boolean', default: false }, url: { type: 'string', default: 'http://127.0.0.1:11434' }, json: { type: 'string' }, rescore: { type: 'string' }, quiet: { type: 'boolean', default: false } } });
  if (v.rescore) {
    // re-apply the current checks to saved outputs (after tuning a pattern), without running any model
    const { readdir, readFile } = await import('node:fs/promises');
    const byModel = new Map();
    for (const f of (await readdir(v.rescore)).filter((x) => x.endsWith('.json')).sort()) {
      for (const r of JSON.parse(await readFile(`${v.rescore}/${f}`, 'utf8'))) {
        // several files may hold different sets of the same model
        if (!byModel.has(r.model)) byModel.set(r.model, { model: r.model, ok: 0, n: 0, refused: 0, bleeped: 0, seconds: 0, sets: {} });
        const t = byModel.get(r.model);
        for (const [name, s] of Object.entries(r.sets)) {
          if (!s.rows || !SETS[name]) continue;
          if (t.sets[name]) continue;
          const sc = score(SETS[name], s.rows.map((x) => x.out));
          t.sets[name] = `${sc.ok}/${sc.n}`;
          t.ok += sc.ok;
          t.n += sc.n;
          t.refused += sc.rows.filter((x) => x.refused).length;
          t.bleeped += sc.rows.filter((x) => x.bleeped).length;
          t.seconds += name === Object.keys(r.sets)[0] ? 0 : s.seconds; // first set includes model loading
        }
      }
    }
    const all = [...byModel.values()];
    const cols = Object.keys(SETS);
    console.log('model'.padEnd(58), 'total'.padEnd(8), cols.map((c) => c.replace('-context', '+ctx').padEnd(9)).join(''), 'ref blp  warm s');
    for (const t of all.sort((a, b) => b.ok / Math.max(1, b.n) - a.ok / Math.max(1, a.n))) {
      console.log(t.model.replace('hf.co/', '').slice(0, 57).padEnd(58), `${t.ok}/${t.n}`.padEnd(8), cols.map((c) => (t.sets[c] || '-').padEnd(9)).join(''), String(t.refused).padEnd(3), String(t.bleeped).padEnd(4), t.seconds.toFixed(0));
    }
    return;
  }
  const sets = (v.sets ? v.sets.split(',') : Object.keys(SETS)).filter((s) => SETS[s]);
  const models = v.models ? v.models.split(',') : v.builtin ? [] : await listModels({ api: 'ollama', url: v.url });
  const results = [];
  const run = async (label, translate) => {
    const r = { model: label, sets: {}, ok: 0, n: 0, seconds: 0, refused: 0, bleeped: 0 };
    for (const name of sets) {
      const [source, target] = name.split('-');
      const set = SETS[name];
      const t0 = performance.now();
      let out;
      try {
        out = await translate(set.map((x) => x[0]), source, target);
      } catch (e) {
        r.sets[name] = { error: String(e.message || e).slice(0, 120) };
        continue;
      }
      const sc = score(set, out);
      const secs = (performance.now() - t0) / 1000;
      r.sets[name] = { ok: sc.ok, n: sc.n, seconds: +secs.toFixed(1), rows: sc.rows };
      r.ok += sc.ok;
      r.n += sc.n;
      r.seconds += secs;
      r.refused += sc.rows.filter((x) => x.refused).length;
      r.bleeped += sc.rows.filter((x) => x.bleeped).length;
      console.log(`${label}  ${name}: ${sc.ok}/${sc.n} in ${secs.toFixed(1)} s`);
      if (!v.quiet) for (const row of sc.rows) console.log(`   ${row.pass ? 'ok ' : row.refused ? 'REF' : row.bleeped ? 'BLP' : '-- '} ${row.src}  =>  ${row.out}`);
    }
    results.push(r);
    if (v.json) await writeFile(v.json, JSON.stringify(results, null, 1));
  };

  if (v.builtin) {
    const { createEngine } = await import('../app/engine.mjs');
    const { builtinTranslate } = await import('../src/core/translate-mt.js');
    const engine = await createEngine();
    await run('built-in (FuguMT/OPUS-MT)', (texts, s, t) => builtinTranslate(texts, s, t, engine.host.getTranslator, engine.host.mtPairs));
  }
  for (const model of models) {
    await run(model, async (texts, source, target) => {
      // raw output, without the refusal/bleep filter, so those get counted
      const out = await llmTranslate(texts, { api: 'ollama', url: v.url, model, source, target, timeoutMs: 600000, raw: true });
      return out;
    });
  }
  console.log('\nmodel'.padEnd(64), 'score'.padEnd(9), 'refused bleeped  seconds');
  for (const r of results.sort((a, b) => b.ok / Math.max(1, b.n) - a.ok / Math.max(1, a.n))) console.log(r.model.padEnd(63), `${r.ok}/${r.n}`.padEnd(9), String(r.refused).padEnd(7), String(r.bleeped).padEnd(8), r.seconds.toFixed(0));
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
