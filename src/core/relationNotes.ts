// Pure presentation helper for relations (no Node imports) so the sandboxed panel can use it too.
import type { Relation } from '../types'

/** Human-readable Chinese explanation of where a relation's edge came from. */
export function relationSourceNotes(
  relation: Relation,
  nameOf: (skillId: string) => string = (id) => id
): string[] {
  switch (relation.type) {
    case 'mention':
      return relation.mentions.map((mention) => {
        const lines = mention.lines.map((line) => line.line).join('、')
        const example = mention.lines[0]?.text ?? ''
        return `${nameOf(mention.from)} 的 SKILL.md 提及「${mention.token}」：第 ${lines} 行（例：${example}）`
      })
    case 'shared-resource':
      return relation.matches.map(
        (match) =>
          `${nameOf(relation.a)} 的 ${match.aPath} 与 ${nameOf(relation.b)} 的 ${match.bPath} 内容相同（${match.size} 字节，sha256 ${match.hash.slice(0, 8)}）`
      )
    case 'co-located':
      return [
        `共同安装在 ${relation.bots
          .map((bot) => `bot「${bot.botName ?? bot.botId}」(${bot.botId})`)
          .join('、')} 的私有技能目录`
      ]
    case 'shared-name':
      return [
        `同名技能「${relation.name}」：SKILL.md ${
          relation.identical ? '内容一致' : '内容不一致（已漂移）'
        }${relation.symlink ? '，且指向同一目录（软链接/同路径）' : ''}（哈希 ${relation.aHash.slice(0, 8)} ↔ ${relation.bHash.slice(0, 8)}）`
      ]
  }
}
