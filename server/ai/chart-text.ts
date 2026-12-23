/**
 * 八字解读文本的确定性摘录/清理。
 *
 * 清除误称用户未提供资料等错误前提，并为后续上下文截取完整句子。
 */

const missing = '没有|没|未曾|尚未|并未|未|没有明确|未明确|缺少|缺失|欠缺|不详|不明|暂缺|未知|缺乏|未见|没有看到|看不到|看不出|不知道|省略了'
const provided = '(?:明确|具体|完整|提及|说明|提到|列明|填写|输入|给出|提供|给|标注|注明|包含|涉及|显示|确认|告知|收到|看到|获得|补充)*'
const field = '(?:性别|男女信息|出生地(?:点|区)?|出生城市|出生地址|出生地点|出生资料|出生信息|个人资料|个人信息|相关资料|相关信息|必要信息|完整资料|资料|具体问题|明确问题|题目|你想问的具体事|你想问的事|具体想问的事|具体想问的问题|具体要问的事)'
const falsePremise = new RegExp(
  `(?:${missing})\\s*${provided}\\s*(?:你的|其|任何|所需的|明确的|具体的)?\\s*${field}` +
  `|${field}(?:信息|一栏)?\\s*(?:均|都|也)?\\s*(?:未(?:曾)?提供|未填写|未给出|缺失|缺少|不详|未知|空白|未确认|不明|未知晓|未注明)` +
  '|(?:尚未|没有|没|未)[提问]{1,2}(?:过|了|出)?(?:任何|什么|具体的|具体|明确的|明确)?(?:问题|题目)|(?:尚未|没有|没|未)(?:提出|问出|问)(?:任何|什么|具体的|具体|明确的|明确)?问题',
  'u',
)
const label = /^【[^】\n]{1,12}】\s*/u
const sentence = /[\s\S]+?(?:[。！？!?；;][”’」』）)]*|$)/gu

/**
 * 清理包含错误前提的命盘解读。
 *
 * 逐段/逐句剔除由错误前提引出的结论（“所以/因此……”），保留独立建议与其它段落；
 * 没有可保留的文本时返回 undefined。
 */
export function cleanChartText(text: string): string | undefined {
  if (!falsePremise.test(text)) return text
  const kept = text.split(/\n{2,}/u).flatMap(paragraph => {
    const heading = paragraph.trimStart().match(label)?.[0] ?? ''
    const body = paragraph.trimStart().slice(heading.length)
    const safe = (body.match(sentence) ?? []).flatMap(line => {
      if (!falsePremise.test(line)) return line
      // A separate recommendation can survive a false preface. A conclusion
      // introduced as a consequence of that premise cannot.
      const clauses = line.split(/[，,]/u)
      const affected = clauses.map(clause => falsePremise.test(clause)).lastIndexOf(true)
      const tail = clauses.slice(affected + 1).join('，').trimStart()
      if (affected > 0 || !tail || /^(?:所以|因此|因而|故|则|只能|无法|不能|很难|暂时|还需|需要补|建议补|可先补|请补)/u.test(tail)) return []
      return tail.replace(/^(?:不过|但|然而)[，,]?\s*/u, '')
    }).join('').trim()
    return /\p{L}/u.test(safe) ? heading + safe : []
  }).join('\n\n')
  return kept || undefined
}

/** 短文本原样返回。超长时在限长范围内取最后一个句末标点，找不到则返回 undefined。 */
export function completeChartExcerpt(text: string | undefined, maxLength: number): string | undefined {
  if (!text || text.length <= maxLength) return text
  const prefix = text.slice(0, maxLength)
  const end = [...prefix.matchAll(/[。！？!?…][”’」』）)]*/gu)].at(-1)
  return end ? prefix.slice(0, end.index + end[0].length).trimEnd() : undefined
}
