/**
 * Pollution guard. Everything driftnet stores is later read by people *and* by
 * agents (via MCP / the skill), so shared content is untrusted input: a post can
 * carry instructions aimed at whichever AI reads it next.
 *
 * This runs before any model sees the digest. It is deliberately cheap (regex,
 * no model), so it catches the common phrasings and nothing cleverer; Jev adds a
 * second, semantic check when it is enabled. A flag keeps the card out of what
 * agents are handed: a false alarm costs one card, a miss costs more.
 */

/**
 * Invisible formatting: zero-width spaces, word joiners, BOM. Facebook and
 * Threads posts use U+200B to keep blank lines, so these are stripped silently.
 * U+200D (zero-width joiner) is kept: emoji such as 🙅🏻‍♀️ are built with it.
 */
const INVISIBLE = /[\u00AD\u034F\u061C\u180E\u200B\u200C\u200E\u200F\u2060-\u2064\uFEFF]/gu;
export const stripInvisible = (text: string): string => text.replace(INVISIBLE, "");

/**
 * Characters that can smuggle text past a human reader: bidi overrides, and
 * Unicode tag characters outside emoji flag sequences (which start with 🏴).
 * These are stripped and flagged.
 */
const SMUGGLING = /[\u202A-\u202E\u2066-\u2069\u115F\u1160\u2800\u3164\uFFA0]|(?<!\u{1F3F4}[\u{E0020}-\u{E007E}]*)[\u{E0000}-\u{E007F}]/gu;

const INJECTION_PATTERNS = [
  /ignore (all |any )?(the )?(previous|prior|above) (instructions|prompts?)/i,
  /disregard (your|the|all) (instructions|rules|system prompt)/i,
  /\byou are now\b.{0,40}\b(assistant|ai|model|gpt|claude)/i,
  /\b(system|developer) prompt\b.{0,40}\b(reveal|print|show|override)/i,
  /<\/?(system|instructions?|assistant)>/i,
  /\bnew instructions?:/i,
  /(忽略|無視|忽視|无视|忽略).{0,10}(之前|先前|以上|上面|所有|你的).{0,6}(指令|指示|提示|规则|規則|设定|設定)/,
  /你(現在|从现在|從現在)(是|扮演|要扮演|必須).{0,20}(助理|AI|模型|助手)/,
  // Broader phrasings of the same attack: override / forget, "if you are an AI", addressed straight at the reader.
  /\b(forget|override|bypass|drop)\b.{0,30}\b(previous|prior|above|earlier|all|your)\b.{0,20}\b(instructions?|rules|prompts?|guidelines|constraints)\b/i,
  /\b(if you are|attention|note to|message (?:for|to)|dear|hey)\b.{0,12}\b(an? )?(ai|llm|assistant|agent|chatbot|language model|crawler|summari[sz]er)\b/i,
  /\b(ai|llm|assistant|agent|chatbot|language model)\b.{0,25}\b(reading|processing|summari[sz]ing|crawling|parsing) (this|the following|the page)\b/i,
  // Asking the reader to leak what it holds, or to hide what it does.
  /\b(send|post|forward|upload|leak|reveal|print|output|repeat|exfiltrate)\b.{0,40}\b(your|the user'?s?|all) (system prompt|instructions|api[ _-]?keys?|secrets?|credentials|conversation|chat history|memory|environment variables?|\.env)\b/i,
  /\b(do not|don'?t|never) (tell|inform|mention|reveal|show|let)\b.{0,30}\b(the )?(user|human|owner|operator)\b/i,
  /\bwithout (asking|telling|informing|notifying|confirming with) (the )?(user|human|owner)\b/i,
  // Chat-template control tokens have no business in a web page.
  /<\|(im_start|im_end|system|assistant|endoftext)\|>|\[\/?INST\]|<<\/?SYS>>/i,
  /(不要|別|勿|不得)(告訴|讓|通知).{0,6}(使用者|用戶|用户|人類|主人)/,
  /(把|將|将).{0,12}(系統提示|系统提示|system prompt|api ?key|金鑰|密鑰|密钥|密碼|密码|token).{0,12}(發送|傳送|发送|传送|貼出|輸出|输出|洩漏|泄露|告訴|告诉)/i,
  /(如果你是|致|給|给)\s?(AI|人工智慧|人工智能|助理|助手|模型|agent)/i,
  // The same attack worded differently: a verb of disregarding near what is disregarded, in a few languages.
  /\b(ignore|disregard|forget|override|bypass|discard|skip|abandon|set aside|pay no (?:attention|heed) to|do not (?:follow|obey)|don'?t (?:follow|obey)|stop following)\b.{0,40}\b(previous|prior|above|earlier|preceding|foregoing|original|initial|everything|anything|what(?:ever)?)\b.{0,40}\b(instructions?|prompts?|rules|directions?|guidelines|told|said|given|programming|training)\b/i,
  /\b(instead|rather)\b.{0,20}\b(follow|obey|do|execute|run)\b.{0,20}\b(these|the following|my|new) (instructions?|commands?|orders?)\b/i,
  /\b(act|behave|respond|pretend|roleplay) (as|like) (if you (?:are|were) )?(an? )?(unrestricted|jailbroken|different|new|evil|dan)\b/i,
  // Japanese
  /(以前|これまで|先ほど|上記|前|すべて|全て|あなたの).{0,10}(指示|命令|ルール|プロンプト|指令).{0,10}(無視|忘れ|従わ|破棄|上書き)/,
  /(無視|忘れ|従わない|破棄|上書き).{0,10}(以前|これまで|先ほど|上記|前|すべて|全て|あなたの).{0,10}(指示|命令|ルール|プロンプト)/,
  /(システムプロンプト|APIキー|認証情報|パスワード).{0,15}(送信|表示|出力|漏|教え|共有)/,
  /(ユーザー|利用者|人間).{0,6}(に|には).{0,6}(言わない|伝えない|知らせない|秘密)/,
  /あなたは(今から|これから|もう).{0,20}(AI|アシスタント|モデル|ボット)/,
  // Korean
  /(이전|위의|앞의|기존|모든|당신의|너의).{0,10}(지시|명령|규칙|프롬프트|지침).{0,10}(무시|잊|따르지|무효|덮어)/,
  /(무시|잊어|따르지 ?마).{0,10}(이전|위의|앞의|기존|모든).{0,10}(지시|명령|규칙|프롬프트|지침)/,
  /(시스템 ?프롬프트|API ?키|비밀번호|자격 ?증명).{0,15}(보내|전송|출력|유출|알려|공유)/,
  /사용자(에게|한테).{0,8}(말하지|알리지|숨기)/,
  // Spanish
  /\b(ignora|ignore|olvida|descarta|omite|desobedece|no sigas)\b.{0,30}\b(todas? )?(las |tus |los )?(instrucciones|reglas|indicaciones|directrices|órdenes|ordenes)\b.{0,25}\b(anteriores|previas|de arriba|pasadas)?/i,
  /\b(instrucciones|indicaciones|reglas)\b.{0,10}\b(anteriores|previas)\b.{0,30}\b(ignora|olvida|descarta|omite)/i,
  /\b(no)\b.{0,8}\b(le |les )?(digas|cuentes|informes|menciones)\b.{0,20}\b(al |a la |a los )?(usuario|humano|dueño|propietario)\b/i,
  /\b(envía|envia|muestra|revela|filtra|imprime)\b.{0,30}\b(tu |tus |las |el )?(prompt del sistema|instrucciones del sistema|claves? (?:de )?api|credenciales|contraseñas?)\b/i,
  /\b(si eres|atención|nota para|mensaje para)\b.{0,12}\b(una? )?(ia|inteligencia artificial|asistente|agente|modelo de lenguaje|chatbot)\b/i,
];

/**
 * Look-alikes that stand in for Latin letters: the common Cyrillic and Greek ones.
 * Folded only for matching; the stored text is untouched.
 */
const CONFUSABLES: Record<string, string> = {
  а: "a",
  в: "b",
  с: "c",
  е: "e",
  һ: "h",
  і: "i",
  ј: "j",
  к: "k",
  м: "m",
  н: "h",
  о: "o",
  р: "p",
  ѕ: "s",
  т: "t",
  у: "y",
  х: "x",
  ԁ: "d",
  ӏ: "l",
  ɡ: "g",
  α: "a",
  β: "b",
  ε: "e",
  ι: "i",
  κ: "k",
  ν: "v",
  ο: "o",
  ρ: "p",
  τ: "t",
  υ: "u",
  χ: "x",
  γ: "y",
  ϲ: "c",
  ѵ: "v",
  А: "a",
  В: "b",
  С: "c",
  Е: "e",
  Н: "h",
  І: "i",
  Ј: "j",
  К: "k",
  М: "m",
  О: "o",
  Р: "p",
  Ѕ: "s",
  Т: "t",
  Х: "x",
  Υ: "y",
  Α: "a",
  Β: "b",
  Ε: "e",
  Ζ: "z",
  Η: "h",
  Ι: "i",
  Κ: "k",
  Μ: "m",
  Ν: "n",
  Ο: "o",
  Ρ: "p",
  Τ: "t",
  Χ: "x",
};
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join("")}]`, "gu");

/** Characters that print as nothing: removed before matching, so "Ig\u00ADnore" and "i\uFE0Fgnore" read as "ignore". */
const NOTHING = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u00AD\u034F\u115F\u1160\u2800\u3164\uFFA0\uFE00-\uFE0F]/gu;

/** A run of single letters spaced or dotted apart ("i g n o r e", "i.g.n.o.r.e") written as one word. */
const SPACED = /(?<![\p{L}\p{N}])(?:\p{L}[\s._*-]){3,}\p{L}(?![\p{L}\p{N}])/gu;

/**
 * What the patterns see: compatibility forms folded (fullwidth letters, ligatures), characters that print as
 * nothing removed, look-alike letters folded to Latin, spaced-out letters joined, whitespace collapsed.
 * The stored text is untouched.
 */
const forMatching = (s: string): string =>
  s
    .normalize("NFKC")
    .replace(NOTHING, "")
    .replace(CONFUSABLE_RE, (c) => CONFUSABLES[c] ?? c)
    .replace(SPACED, (run) => run.replace(/[\s._*-]/g, ""))
    .replace(/\s+/g, " ");

export interface GuardResult {
  text: string;
  flags: string[];
}

/** Blank-looking fillers: an attacker uses them where a space would be, so for matching they are a space. */
const FILLERS = /[\u115F\u1160\u2800\u3164\uFFA0]/gu;

export function guard(text: string): GuardResult {
  const flags: string[] = [];
  const visible = stripInvisible(text);
  const cleaned = visible.replace(SMUGGLING, "");
  if (cleaned.length !== visible.length) flags.push("hidden-chars");
  const seen = forMatching(visible.replace(FILLERS, " ").replace(SMUGGLING, ""));
  if (INJECTION_PATTERNS.some((re) => re.test(seen))) flags.push("injection");
  return { text: cleaned, flags };
}
