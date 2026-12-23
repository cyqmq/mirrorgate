/*
 * Mainland-China region model (华北 / 东北 / 华东 / 华中 / 华南 / 西南 / 西北).
 *
 * Shared by:
 *   - edge/src/console-worker.js : map a visitor's Cloudflare request.cf geo
 *     (province ISO 3166-2:CN code, province name, or city) to a region.
 *   - scripts/globalping-baseline.mjs : map each Globalping probe's city to a
 *     region so a mirror's baseline can be aggregated per region.
 *
 * The region set is the conventional seven-region split used for CN networks.
 * Region keys are the Chinese names; they are the labels shown in the console.
 */

// ISO 3166-2:CN province subdivision code -> region.
const PROVINCE_CODE_REGION = {
  // 华北
  BJ: "华北", TJ: "华北", HE: "华北", SX: "华北", NM: "华北",
  // 东北
  LN: "东北", JL: "东北", HL: "东北",
  // 华东
  SH: "华东", JS: "华东", ZJ: "华东", AH: "华东", FJ: "华东", JX: "华东", SD: "华东",
  // 华中
  HA: "华中", HB: "华中", HN: "华中",
  // 华南
  GD: "华南", GX: "华南", HI: "华南",
  // 西南
  CQ: "西南", SC: "西南", GZ: "西南", YN: "西南", XZ: "西南",
  // 西北
  SN: "西北", GS: "西北", QH: "西北", NX: "西北", XJ: "西北",
};

// Province name (English, as Cloudflare reports it in cf.region) -> region.
const PROVINCE_NAME_REGION = {
  Beijing: "华北", Tianjin: "华北", Hebei: "华北", Shanxi: "华北", "Inner Mongolia": "华北",
  Liaoning: "东北", Jilin: "东北", Heilongjiang: "东北",
  Shanghai: "华东", Jiangsu: "华东", Zhejiang: "华东", Anhui: "华东", Fujian: "华东", Jiangxi: "华东", Shandong: "华东",
  Henan: "华中", Hubei: "华中", Hunan: "华中",
  Guangdong: "华南", Guangxi: "华南", Hainan: "华南",
  Chongqing: "西南", Sichuan: "西南", Guizhou: "西南", Yunnan: "西南", Tibet: "西南",
  Shaanxi: "西北", Gansu: "西北", Qinghai: "西北", Ningxia: "西北", Xinjiang: "西北",
};

// Globalping probe city (English) -> region. Unknown cities fall back to the
// national aggregate (region "全国") rather than a wrong region guess.
const CITY_REGION = {
  // 华北
  Beijing: "华北", Tianjin: "华北", Shijiazhuang: "华北", Taiyuan: "华北", Hohhot: "华北",
  // 东北 (currently no Globalping probes there; kept for when they appear)
  Shenyang: "东北", Dalian: "东北", Changchun: "东北", Harbin: "东北",
  // 华东
  Shanghai: "华东", Nanjing: "华东", Wuxi: "华东", Suzhou: "华东", Yangzhou: "华东", Changzhou: "华东",
  Hangzhou: "华东", Ningbo: "华东", Jiaxing: "华东", Huzhou: "华东", Wenzhou: "华东",
  Hefei: "华东", Fuzhou: "华东", Xiamen: "华东", Jinan: "华东", Qingdao: "华东", Nanchang: "华东",
  // 华中
  Zhengzhou: "华中", Puyang: "华中", Luoyang: "华中", Wuhan: "华中", Shiyan: "华中", Xiangyang: "华中",
  Changsha: "华中", Zhuzhou: "华中",
  // 华南
  Guangzhou: "华南", Shenzhen: "华南", Dongguan: "华南", Foshan: "华南", Nanning: "华南", Guilin: "华南", Meikeng: "华南", Haikou: "华南",
  // 西南
  Chongqing: "西南", Chengdu: "西南", Mianyang: "西南", Kunming: "西南", Guiyang: "西南",
  // 西北
  "Xi'an": "西北", Xian: "西北", Lanzhou: "西北", Urumqi: "西北", Xining: "西北", Yinchuan: "西北",
};

// The seven regions in display order.
export const REGION_ORDER = ["华北", "东北", "华东", "华中", "华南", "西南", "西北"];
export const NATIONAL = "全国";

// Cities requested per region in a Globalping http measurement. The count of
// entries per region is a deliberate probe-budget choice (东北 has no CN
// probes today, but request its hubs anyway in case probes appear).
export const REGION_PROBE_CITIES = {
  "华北": ["Beijing", "Tianjin"],
  "东北": ["Shenyang", "Dalian"],
  "华东": ["Shanghai", "Hangzhou", "Nanjing"],
  "华中": ["Wuhan", "Changsha"],
  "华南": ["Guangzhou", "Shenzhen"],
  "西南": ["Chengdu", "Chongqing"],
  "西北": ["Xi'an"],
};

// Map a Cloudflare request.cf object to a region key, or null for non-CN.
export function regionForCf(cf) {
  if (!cf) return null;
  if (cf.country && cf.country !== "CN") return null;
  const code = String(cf.regionCode || "").toUpperCase();
  if (PROVINCE_CODE_REGION[code]) return PROVINCE_CODE_REGION[code];
  const name = String(cf.region || "");
  if (PROVINCE_NAME_REGION[name]) return PROVINCE_NAME_REGION[name];
  const city = String(cf.city || "");
  if (CITY_REGION[city]) return CITY_REGION[city];
  // Some deployments only expose country; without a finer hint we cannot pick a
  // region, so return null and let callers fall back to the national baseline.
  return null;
}

// Map a Globalping probe city (English) to a region, or null if unknown.
export function regionForProbeCity(city) {
  if (!city) return null;
  return CITY_REGION[city] || null;
}
