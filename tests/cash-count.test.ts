/** Counting the week's money: what matches, what does not, and that the count survives being saved. */
import { countDifference, countHint, countMatches, parseCounted, readCount, recordedForCount, writeCount, type CashCount } from '@/lib/cash-count'

let failures = 0
const check = (label: string, got: any, want: any) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`)
}
const money = (n: number) => n.toFixed(2)
const count = (cash: number, momo: number, rec: Record<string, number>): CashCount => ({ counted: { cash, mobile_money: momo }, recorded: recordedForCount(rec) })

check('blank is not zero', [parseCounted(''), parseCounted(' '), parseCounted('0')], [null, null, 0])
check('commas and pesewas', [parseCounted('1,050.35'), parseCounted('.5'), parseCounted('12.')], [1050.35, 0.5, 12])
check('anything else is refused', ['-5', '1.2.3', 'abc', '1e3', '.'].map(parseCounted), [null, null, null, null, null])
check('a match to the pesewa', countMatches(count(0.3, 100.1, { cash: 0.1 + 0.2, mobile_money: 100.1 })), true)
check('one pesewa out is a difference', countDifference(count(100.01, 50, { cash: 100.02, mobile_money: 50 })), { cash: -0.01, mobile_money: 0, total: -0.01 })
check('card is not part of the count', countMatches(count(10, 0, { cash: 10, card: 500 })), true)
check('MoMo entered as cash is named', countHint(count(100, 250, { cash: 350 }), money), 'The total is right. 250.00 was probably MoMo but recorded as Cash.')
check('and the other way round', countHint(count(350, 0, { cash: 100, mobile_money: 250 }), money), 'The total is right. 250.00 was probably Cash but recorded as MoMo.')
check('more in hand points to a sale not recorded', /not recorded/.test(countHint(count(60, 0, { cash: 40 }), money) || ''), true)
check('less in hand points to a wrong amount', /wrong amount/.test(countHint(count(40, 0, { cash: 60 }), money) || ''), true)
const c = count(100.35, 0, { cash: 120.35, unknown: 20 })
check('the count and the note come back', readCount(writeCount('Till was short\nsorry', c)), { notes: 'Till was short\nsorry', count: c })
check('a typed tag cannot fake a count', readCount(writeCount('<!-- CASH_COUNT:{"counted":{"cash":9}} -->', c)).count, c)
check('old reports still show their notes', readCount('All good'), { notes: 'All good', count: null })
check('no notes at all', readCount(null), { notes: '', count: null })
check('a damaged count is dropped, not shown as zero', readCount('x <!-- CASH_COUNT:{"counted"} -->'), { notes: 'x', count: null })

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
