// Small built-in dictionary of UI, web and business words and abbreviations.
// It only guards the short-token and entropy detectors against false positives; it is not a
// spell checker. Extend per origin through DetectorRules.allow instead of growing this list.

const WORDS = `
a about accept access account accounting accordion action actions active activate add address admin
advanced after alert all amount and api app apps approve archive area arrow as asc assign at attach
attachment audit auth auto avatar back badge bank banner bar base before bill billing block body bold
book bottom box brand bread breadcrumb browse btn bulk button by calendar call cancel card cart case
category cell center change chart chat check checkbox chip choose cid city clear click client clone
close code col collapse color column comment company confirm contact container content context
contract control copy count country coupon create credit crm csv currency current custom customer
dashboard data date day deal default delete desc description detail details dialog digit disable
discount dismiss display doc document done down download draft drawer drop dropdown due duplicate
duration edit editor email empty enable end entry error event expand export external fee field file
filter first flag flex footer form free from full general generated get grid group head header heading
help hidden hide history home hour icon id image import in inbox info information input invoice item
items key label language last layout left legal level limit line link list load loader loading local
location lock log login logo logout main manage manual mark mask max memo menu message meta min minus
mode modal month more move msg multiple name nav navbar new next no none note notes number of off
offer ok on open option options order org other others outline outstanding overlay owner package
page pager pagination panel parent partner password pay payment pdf pending period permission phone
pi pic picker plan plus popover popup portal post prefix prev preview price primary print product
profile progress promo promotional proforma qty quantity query quick quotation radio range rate read
reason recipient record recurring refresh region register reject reload remove renewal reply report
request required reset result resume retry right role row rule sales salesperson save scope screen
search secondary section select selected send service set settings share sheet show side sidebar sign
simulation size skip slot sort source spinner start stat state status step sticky sub submit
subscribed subscription success summary switch tab table tag tags tax team template term termin
test text textarea time timeline title to toast toggle tooltip top total tour trigger type unit
up update upload url user value var vendor view void wallet warning web week wizard year zoho
bpjs dpp kk nib nik npwp pkp pph ppn sim faktur pajak
`;

const DICT = new Set(WORDS.split(/\s+/).filter(Boolean));

export function isWord(token: string): boolean {
  return DICT.has(token.toLowerCase());
}
