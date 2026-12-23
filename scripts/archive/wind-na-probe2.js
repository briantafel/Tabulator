/* Second pass of the 2026-12-23 North America probe (read-only): for the picked IEM stations, their coordinates, height and
 * whether api.weather.gov serves them (and under which provider), so the live collector only gets ids NWS knows. */
import { readFileSync } from "node:fs";
import { UA, sleep } from "./common.js";
const PICK = [["0CO","CO_ASOS"],["AFRC1","CA_DCP"],["ASEC2","CO_DCP"],["BLPC2","CO_DCP"],["C07","CO_ASOS"],["C99","CO_ASOS"],["CAPC2","CO_DCP"],["CIMN5","NM_DCP"],["CKGC1","CA_DCP"],["CMWW4","WY_DCP"],["CO054","CO_RWIS"],["CO055","CO_RWIS"],["CO057","CO_RWIS"],["CO070","CO_RWIS"],["CO115","CO_RWIS"],["CO120","CO_RWIS"],["CO123","CO_RWIS"],["CO124","CO_RWIS"],["CO154","CO_RWIS"],["CO155","CO_RWIS"],["CO157","CO_RWIS"],["CO159","CO_RWIS"],["CPLC1","CA_DCP"],["CPPW1","WA_DCP"],["CRLNV","NV_RWIS"],["CVRNV","NV_RWIS"],["DBYV1","VT_DCP"],["DJTC2","CO_DCP"],["DRYC2","CO_DCP"],["DUCC1","CA_DCP"],["DXCNV","NV_RWIS"],["EMRV1","VT_DCP"],["ERYC1","CA_DCP"],["GLNNV","NV_RWIS"],["GNON2","NV_DCP"],["GSCN5","NM_DCP"],["GTGW4","WY_DCP"],["GWFW1","WA_DCP"],["GXSC1","CA_DCP"],["GYPC1","CA_DCP"],["HHMC1","CA_DCP"],["HTDC2","CO_DCP"],["ICNNV","NV_RWIS"],["ITD29","ID_RWIS"],["ITD50","ID_RWIS"],["ITDE6","ID_RWIS"],["KAHNV","NV_RWIS"],["KIJ","UT_RWIS"],["KTET","WY_RWIS"],["LBFO3","OR_DCP"],["LEDV1","VT_DCP"],["LVPN5","NM_DCP"],["LVYN2","NV_DCP"],["MCHC2","CO_DCP"],["MEFW1","WA_DCP"],["MELC1","CA_DCP"],["MIDN5","NM_DCP"],["MMNV1","VT_DCP"],["MTNW1","WA_DCP"],["MTSC1","CA_DCP"],["MVAN6","NY_DCP"],["N24","NM_ASOS"],["NFFI1","ID_DCP"],["OD131","OR_RWIS"],["OD144","OR_RWIS"],["OD155","OR_RWIS"],["OD160","OR_RWIS"],["OD161","OR_RWIS"],["OD162","OR_RWIS"],["ODT31","OR_RWIS"],["ODT55","OR_RWIS"],["ODT88","OR_RWIS"],["OHOI1","ID_DCP"],["OMFW1","WA_DCP"],["ONCC1","CA_DCP"],["PCRI1","ID_DCP"],["PSO","CO_ASOS"],["PVPN2","NV_DCP"],["RBXC1","CA_DCP"],["RCKC1","CA_DCP"],["RNFO3","OR_DCP"],["RNYC1","CA_DCP"],["RSMNV","NV_RWIS"],["RXFO3","OR_DCP"],["SANNV","NV_RWIS"],["SCSNV","NV_RWIS"],["SECNV","NV_RWIS"],["SFWN5","NM_DCP"],["SILC1","CA_DCP"],["SKYN2","NV_DCP"],["SLMC1","CA_DCP"],["SMDC1","CA_DCP"],["SMP","WA_ASOS"],["SODC2","CO_DCP"],["SPONV","NV_RWIS"],["SPRNV","NV_RWIS"],["SRON6","NY_DCP"],["SSTN2","NV_DCP"],["SWH","UT_RWIS"],["TAPC2","CO_DCP"],["TINDX","WA_RWIS"],["TIOC1","CA_DCP"],["TIRC1","CA_DCP"],["TLAUR","WA_RWIS"],["TPR","UT_RWIS"],["TRUN5","NM_DCP"],["UTBTN","UT_RWIS"],["UTCDF","UT_RWIS"],["UTDEV","UT_RWIS"],["UTMFS","UT_RWIS"],["UTMON","UT_RWIS"],["UTONM","UT_RWIS"],["UTPOW","UT_RWIS"],["UTTAG","UT_RWIS"],["UTWLC","UT_RWIS"],["VPFW1","WA_DCP"],["VT001","VT_RWIS"],["VT003","VT_RWIS"],["VT004","VT_RWIS"],["VT007","VT_RWIS"],["VT014","VT_RWIS"],["VT021","VT_RWIS"],["VT022","VT_RWIS"],["VT023","VT_RWIS"],["VT025","VT_RWIS"],["VT026","VT_RWIS"],["VT028","VT_RWIS"],["VT035","VT_RWIS"],["VT040","VT_RWIS"],["WDRN5","NM_DCP"],["WFRV1","VT_DCP"],["WPKO3","OR_DCP"],["WSDNV","NV_RWIS"],["WSFO3","OR_DCP"],["XMSNV","NV_RWIS"],["ZEPNV","NV_RWIS"]];
const get = async (u) => {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(u, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(30000) });
      if (r.status === 404) return null;
      if (r.ok) return await r.json();
    } catch (e) { console.log(`  retry ${u}: ${e.message}`); }
    await sleep(3000 * (i + 1));
  }
  return { failed: true };
};
for (const [id, net] of PICK) {
  const iem = (await get(`https://mesonet.agron.iastate.edu/api/1/station/${id}.json`))?.data?.find((x) => x.network === net);
  await sleep(300);
  const nid = net.endsWith("_ASOS") ? `K${id}` : id;
  const n = await get(`https://api.weather.gov/stations/${nid}`);
  let w = null;
  if (n?.properties) {
    const o = await get(`https://api.weather.gov/stations/${nid}/observations?limit=6`);
    w = (o?.features ?? []).find((f) => f.properties.windSpeed?.value != null)?.properties.timestamp ?? null;
  }
  console.log("PICK " + JSON.stringify({ id, net, lat: iem?.latitude ?? null, lon: iem?.longitude ?? null, elev: iem?.elevation ?? null, iname: iem?.name ?? null,
    nws: n?.failed ? "failed" : n?.properties ? nid : null, nname: n?.properties?.name ?? null, provider: n?.properties?.provider ?? null, ncoord: n?.geometry?.coordinates ?? null, live: w }));
  await sleep(150);
}
