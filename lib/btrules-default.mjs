// Starting keyword rules for auto book time (admin-editable afterwards; stored in settings "book_time_rules").
// See lib/btmatch.mjs for the keyword syntax:  word = start of a word,  *word = anywhere,  longest keyword wins.
// "Tier N", or the word the SKU description uses for that tier ("Moderate Software Repair for a Windows machine").
const TIER_WORDS = ["basic", "moderate", "intermediate", "complex", "advanced"];
const tiers = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [`Tier ${i + 1} Software`, [`tier ${i + 1}`, `${TIER_WORDS[i]} software`]]));
const tune = { "Tuneup/Lvl 1": ["tune up", "tuneup", "hardware tuneup", "lvl 1 clean", "level 1 clean", "basic cleaning"],
  "Liquid/Lvl 2": ["liquid", "liquid damage", "water damage", "corrosion", "ultrasonic", "deep clean", "lvl 2 clean", "level 2 clean"] };

export const DEFAULT_BT_RULES = {
  v: 1,
  base: 5,   // bump when the starting rules change; saved rules get upgradeRules() applied

  // Software services priced on the tier ladder: the closest price picks the tier.
  tierPrices: [59.99, 119.99, 179.99, 239.99, 299.99],
  // A line whose name has one of these is an add-on (never the main repair unless it's the only one).
  addonKeywords: ["add on", "zsu"],
  // Catch-all repair per sheet: unrecognized parts / bundles count as this ADD-ON (never as the main repair).
  defaults: {
    phone: "Modular Part", tablet: "Modular Part", watch: "Modular Part", c_music_player: "Modular Part", handheld: "Modular Part",
    console: "Modular Part", controller: "Modular Part", moduleLaptops: "Modular Part", desktop: "Modular Part", allInOne: "Modular Part",
    c_audio_equipment: "Modular Part",
  },
  // Labor SKUs (RS category contains…). A labor SKU with no repair keyword counts for nothing — e.g. the generic
  // "Hardware Repair (Modular)" SKU. Bundles are never labor.
  labor: {
    categories: ["labor", "service"], names: ["misc labor", "labor"],
    // Profit labor (PCB work, consults other than the 15-minute one): never a book-time repair; on a ticket with no
    // repair it goes by profit × Misc Repair minutes.
    profit: ["soldering", "pcb repair", "pcb", "microsolder", "consult", "consultation"],
    // Plain labor (the labor half of a repair): counts nothing, alone or not.
    plain: ["modular", "hardware repair", "misc labor", "labor"],
  },
  ignore: {
    // Device sales: a line with a storage size (64GB, 1TB) or a 15-digit IMEI and no repair word — selling a phone or
    // laptop isn't a service ("iPhone SE 2022 - BLACK - 35793…- 64GB", "LENOVO LAPTOP 256GB, 8GB"). "256GB SSD" still counts.
    deviceSales: true,
    categories: ["sale", "coupon", "deposit", "partner", "rush fee"],
    names: ["coupon", "deposit", "bench fee", "shipping", "usps", "rush fee", "gift card", "mileage", "loaner",
      "processing fee", "mobile fee", "mwtp", "screw", "tempered glass", "protector", "aux", "usb c headphone", "sata cable", "magnetic case", "adventurer case",
      // accessories (special orders included — matched on the description too): selling them isn't a repair
      "phone case", "wallet case", "otterbox", "popsocket", "pop socket", "car mount", "wall charger", "car charger", "charging cable", "lightning cable", "usb c cable", "earbuds", "lens protector", "privacy glass", "accessory"],
  },
  models: {
    phone: {
      "iPhone 15≥": { names: ["iphone 15", "iphone 15 plus", "iphone 16", "iphone 17", "iphone air", "ip15", "ip15pl", "ip16", "ip17", "ipair"] },
      "iPhone ≤15 Pro": { names: ["iphone", "iphone 15 pro", "ip6", "ip7", "ip8", "ipx", "ipse", "ip11", "ip12", "ip13", "ip14", "ip15p", "ip15pm"], categories: ["phone ; iphone"] },
      "Samsung Ultra": { names: [20, 21, 22, 23, 24, 25, 26, 27, 28, 29].flatMap(n => [`s${n} ultra`, `s${n}u`]) },
      "Misc Android": { names: [...Array.from({ length: 22 }, (_, i) => `s${i + 8}`), "samsung", "galaxy", "galaxy note", "note 8", "note 9", "note 10", "note 20", "z fold", "z flip", "pixel", "motorola", "moto", "oneplus", "doogee", "ulefone", "tcl", "nokia", "android"], categories: ["phone ; samsung", "phone ; other", "phone ; android", "phone ; google"] },
    },
    tablet: {
      "iPad Base Model": { names: ["ipad", "ipad mini", "ipda", "ipdmn", "ipd"], categories: ["tablet ; ipad"] },
      "iPad Pro / Air": { names: ["ipad pro", "ipad air", "ipdpro", "ipdair", "ipdp", "ipdair"] },
      "Misc Android": { names: ["galaxy tab", "tab a", "tab s", "tablet", "fire hd", "kindle"], categories: ["tablet ; samsung", "tablet ; android", "tablet ; other"] },
    },
    watch: {
      "Apple Watch": { names: ["apple watch", "iw"], categories: ["apple watch"] },
      "Misc Android": { names: ["galaxy watch", "smart watch", "smartwatch", "pixel watch", "fitbit", "garmin"], categories: ["smart watch"] },
    },
    c_music_player: {
      "iPod Touch": { names: ["ipod touch"] },
      "iPod Classic": { names: ["ipod classic", "ipod video", "ipod nano"] },
      "Misc MP3 Player": { names: ["ipod", "mp3", "zune", "sandisk"] },
    },
    handheld: {
      "Switch": { names: ["switch"] },
      "Switch Lite": { names: ["switch lite"] },
      "Switch OLED": { names: ["switch oled"] },
      "Switch 2": { names: ["switch 2"] },
      "Gameboy (Any)": { names: ["game boy", "gameboy", "gba", "gbc"] },
    },
    console: {
      "Xbox Series X": { names: ["series x", "xbox series", "xbox series x", "xbsx", "xsx"] },
      "Xbox Series S": { names: ["series s", "xbox series s", "xbss", "xss"] },
      "Xbox One": { names: ["xbox one", "xb1"] },
      "PS5": { names: ["ps5", "playstation 5", "ps5 slim", "ps5 pro"] },
      "Retro Console": { names: ["ps4", "ps3", "ps2", "ps1", "playstation 4", "playstation 3", "xbox 360", "wii", "gamecube", "n64", "snes", "nes", "sega", "genesis", "atari", "cartridge", "cr2032", "cr2025", "cr1616"] },
    },
    controller: {
      "Xbox": { names: ["xbox controller", "xbox elite", "elite controller", "bumper switch"], categories: ["game controller ; microsoft"] },
      "Playstation": { names: ["dualsense", "dualshock", "ps5 controller", "ps4 controller", "playstation controller"], categories: ["game controller ; sony"] },
      "SCUF": { names: ["scuf"] },
      "Switch Pro": { names: ["switch pro", "pro controller"], categories: ["game controller ; nintendo"] },
      "Joycon x1": { names: ["joycon", "joy con"] },
      "Joycon x2": { names: ["joycons", "joy cons", "pair of joy"] },
      "Other/Misc": { names: ["controller"], categories: ["game controller"] },
    },
    moduleLaptops: {
      "Laptop": { names: ["laptop", "notebook", "chromebook", "windows"] },
      "<2015 Macbook": { names: ["macbook 2008", "macbook 2009", "macbook 2010", "macbook 2011", "macbook 2012", "macbook 2013", "macbook 2014", "macbook 2015", "a1278", "a1286", "a1297", "a1398", "a1425", "a1465", "a1466", "a1502"] },
      "2016> Macbook": { names: ["macbook", "macos", "mac os"] },
    },
    desktop: {
      "Windows Desktop": { names: ["desktop", "gaming pc", "windows pc", "tower"], categories: ["hardware ; desktop"] },
      "Mac Mini": { names: ["mac mini", "mac studio"] },
    },
    allInOne: {
      "Windows All-in-One": { names: ["all in one", "aio pc"], categories: ["hardware ; all in one"] },
      "iMac": { names: ["imac"], categories: ["hardware ; imac"] },
    },
    c_audio_equipment: { "Misc Headphones": { names: ["headphones", "airpods", "earbuds", "beats", "headset"] } },
  },
  repairs: {
    phone: {
      "Screen": ["screen", "screen repair", "lcd", "*lcd", "*oled", "oled", "display", "digitizer"],
      "Battery": ["battery", "*batt"],
      "Port": ["port", "charging port", "charge port", "*chrg"],
      "Back Only": ["back glass", "*bkgls", "back cover", "back panel"],
      "Back + Frame": ["housing", "oem housing", "*hsg", "frame"],
      "Camera Lens": ["camera lens", "lens"],
      "Modular Part": ["camera", "speaker", "*spkr", "earpiece", "button", "*pwr", "flex", "*mbf", "*wcc", "wireless charging", "*prox", "*antbrd", "*antcbl", "*antflex", "antenna", "sim tray", "taptic", "vibrat", "home button", "*hmblk", "*hmwht", "*hmslv", "microphone"],
      ...tune, ...tiers(4),
    },
    tablet: {
      "Screen": ["screen", "screen repair", "lcd", "*lcd", "*oled", "display", "digitizer", "*digit", "glass replacement"],
      "Battery": ["battery", "*batt"],
      "Soldered Part": ["soldered", "port", "charging port", "*chrg", "headphone jack", "*hpj", "home button", "*hmblk", "*hmwht", "*hmslv"],
      "Modular Part": ["camera", "speaker", "button", "*pwr", "flex", "microphone", "antenna"],
      ...tune, ...tiers(4),
    },
    watch: {
      "Screen": ["screen", "screen repair", "lcd", "*lcd", "*oled", "display", "digitizer", "glass"],
      "Battery": ["battery", "*batt"],
      "Modular Part": ["crown", "button", "flex", "sensor", "*wrbtn"],
      ...tune,
    },
    c_music_player: {
      "Screen": ["screen", "screen repair", "lcd", "display", "digitizer"],
      "Battery": ["battery", "*batt"],
      "Port": ["port", "dock connector", "charging"],
      "Camera Lens": ["camera lens", "lens"],
      "Modular Part": ["hard drive", "click wheel", "headphone jack", "button", "flex", "sd adapter", "iflash"],
      ...tune, ...tiers(4),
    },
    handheld: {
      "Display": ["lcd", "display", "oled screen", "oled display", "screen", "screen repair"],
      "Digitizer": ["digitizer", "touch screen", "touch panel"],
      "Battery": ["battery", "*batt"],
      "Port": ["port", "charging port", "usb c"],
      "PCB Repair": ["pcb", "solder", "board repair", "reflow", "ic", "fuel gauge"],
      "Modular Part": ["daughterboard", "board", "bar assembly", "connector", "jack", "slider", "game card reader", "card reader", "slot", "button", "flex", "joystick", "fan", "speaker", "kickstand", "shell", "housing", "rail"],
      "Lvl 1 Cleaning": ["cleaning", "clean"],
      "Lvl 2 Cleaning": ["deep clean", "lvl 2 clean", "level 2 clean"],
      "Software": ["osu", "system update", "firmware", "console software", "switch software"],
    },
    console: {
      "Port": ["hdmi", "port", "*hdmi"],
      "PSU": ["psu", "power supply"],
      "PCB Repair": ["pcb", "solder", "soldering", "apu", "reflow", "ic", "*hdmiic"],
      "Modular Part": ["fan", "disc drive", "drive", "button", "board", "flex", "ssd", "shell", "cooler", "module", "socket", "connect", "battery"],
      "Lvl 1 Cleaning": ["cleaning", "clean"],
      "Lvl 2 Cleaning": ["deep clean", "lvl 2 clean", "level 2 clean", "thermal paste", "thermal compound", "repaste"],
      "Software": ["osu", "system update", "firmware", "console software", "switch software"],
    },
    controller: {
      "TMR Mod": ["tmr", "hall effect"],
      "Misc Solder": ["solder", "soldering", "joystick", "stick drift", "drift", "trigger"],
      "Modular Part": ["module", "rail", "slider", "bumper", "button", "shell", "battery", "jack", "flex", "board"],
      "Tuneup/Lvl 1": tune["Tuneup/Lvl 1"], "Liquid/Lvl 2": tune["Liquid/Lvl 2"],
    },
    moduleLaptops: {
      "Screen": ["screen", "screen repair", "lcd", "display"],
      "Rivets/Lid": ["hinge", "lid", "rivet"],
      "Battery": ["battery", "*batt"],
      "Palmrest": ["palmrest", "palm rest", "keyboard", "top case"],
      "SSD + OS": ["ssd", "hdd", "hard drive", "nvme"],
      "PCB Repair": ["pcb", "pcb data recovery", "solder", "soldering", "microsolder"],
      "MOBO Replacement": ["motherboard", "logic board", "mobo"],
      "Modular Part": ["fan", "ram", "port", "speaker", "trackpad", "touchpad", "jack", "dc jack", "power jack", "dc in", "charging port", "usb port", "button", "cable", "flex", "board", "webcam", "camera", "microphone", "wifi", "antenna"],
      "Lvl 1 Cleaning": ["cleaning", "basic cleaning", "clean"],
      "Lvl 2 Cleaning": ["deep clean", "thermal compound", "thermal paste", "repaste"],
      ...tiers(5),
    },
    desktop: {
      "CPU": ["cpu", "processor"],
      "CPU Cooler": ["cpu cooler", "aio cooler", "liquid cooler"],
      "RAM": ["ram", "memory"],
      "SSD + OS": ["ssd", "hdd", "hard drive", "nvme"],
      "Motherboard": ["motherboard", "mobo", "pcb"],
      "PSU": ["psu", "power supply"],
      "Modular Part": ["fan", "gpu", "graphics card", "wifi card", "cmos", "cr2032", "port", "jack", "dc jack", "power jack", "dc in", "charging port", "usb port", "button", "cable", "flex", "board", "webcam", "camera", "microphone", "wifi", "antenna"],
      "Lvl 1 Cleaning": ["cleaning", "basic cleaning", "clean"],
      "Lvl 2 Cleaning": ["deep clean", "thermal compound", "thermal paste", "repaste"],
      ...tiers(5),
    },
    allInOne: {
      "Screen": ["screen", "screen repair", "lcd", "display"],
      "SSD + OS": ["ssd", "hdd", "hard drive"],
      "PCB Repair": ["pcb", "solder", "soldering"],
      "MOBO Replacement": ["motherboard", "logic board"],
      "Modular Part": ["fan", "ram", "power supply", "speaker", "port", "jack", "dc jack", "power jack", "dc in", "charging port", "usb port", "button", "cable", "flex", "board", "webcam", "camera", "microphone", "wifi", "antenna"],
      "Lvl 1 Cleaning": ["cleaning", "clean"],
      "Lvl 2 Cleaning": ["deep clean", "thermal compound", "thermal paste"],
      ...tiers(5),
    },
    misc: { "15 minute consult": ["15 minute consult"] },
    c_audio_equipment: {
      "Hinge": ["hinge"], "Headband": ["headband"], "Port": ["port", "charging port", "jack"],
      "PCB Repair": ["pcb", "solder"], "Modular Part": ["speaker", "driver", "ear pad", "battery", "button"], "Liquid/Lvl 2": tune["Liquid/Lvl 2"],
    },
  },
  // Exceptions, checked before the repair keywords.
  //   repair "@tier" = software tier from the line's price.   addOnMinutes = what it's worth next to another repair.
  specials: [
    { label: "Air pressure sensor", keywords: ["*aps", "air pressure sensor", "barometer"], sub: "phone", repair: "Modular Part", addOnMinutes: 0 },
    { label: "Biohazard", keywords: ["biohazard"], repair: "Lvl 2 Cleaning" },
    // Software services: a fixed tier on every device type (phone/tablet software is all $59.99, so price can't tell).
    { label: "Malware scan", keywords: ["malware", "malware scans", "virus", "spyware"], repair: "Tier 2 Software" },
    { label: "Restore", keywords: ["restore"], repair: "Tier 1 Software" },
    { label: "Data transfer", keywords: ["data transfer", "data backup"], repair: "Tier 1 Software" },
    { label: "Data recovery", keywords: ["data recovery"], repair: "Tier 3 Software" },
    { label: "Bitlocker", keywords: ["bitlocker"], repair: "Tier 1 Software" },
    { label: "Password removal", keywords: ["password"], repair: "Tier 3 Software" },
    { label: "OS reinstall", keywords: ["reinstall", "os install"], repair: "Tier 3 Software" },
    { label: "Software tuneup", keywords: ["software tuneup", "software tune up"], repair: "Tier 2 Software" },
  ],
};

/** Bring rules saved under older starting rules up to date — only the specific changes, nothing the admin edited is lost. */
export function upgradeRules(r) {
  if (!r || (r.base || 1) >= DEFAULT_BT_RULES.base) return r;
  r = JSON.parse(JSON.stringify(r));
  const addKw = (list, kws) => { for (const k of kws) if (!list.includes(k)) list.push(k); return list; };
  if ((r.base || 1) < 2) {
    // Software services: fixed tiers instead of "tier by price" (phone/tablet software is all $59.99).
    r.specials = (r.specials || []).filter(x => !(x.repair === "@tier" && /software services/i.test(x.label || "")));
    for (const sp of DEFAULT_BT_RULES.specials) if (sp.repair !== "@tier" && /^Tier \d Software$/.test(sp.repair) && !r.specials.some(x => x.label === sp.label)) r.specials.push({ ...sp });
    // Console / handheld "Software": no plain "software" keyword (it grabbed computer software lines).
    for (const sub of ["handheld", "console"]) {
      const l = r.repairs?.[sub]?.Software;
      if (Array.isArray(l)) r.repairs[sub].Software = addKw(l.filter(k => k !== "software"), ["console software", "switch software"]);
    }
    // Tier words from the SKU descriptions ("Moderate Software Repair…").
    const W = ["basic", "moderate", "intermediate", "complex", "advanced"];
    for (const cols of Object.values(r.repairs || {})) for (const [c, l] of Object.entries(cols || {})) {
      const n = /^Tier (\d) Software$/.exec(c)?.[1];
      if (n && Array.isArray(l) && W[n - 1]) addKw(l, [`${W[n - 1]} software`]);
    }
    // Computers: "Windows" / "macOS" name the device type; desktop / all-in-one parts by their RS category.
    const m = r.models || {};
    if (m.moduleLaptops?.Laptop) addKw(m.moduleLaptops.Laptop.names ||= [], ["windows"]);
    if (m.moduleLaptops?.["2016> Macbook"]) addKw(m.moduleLaptops["2016> Macbook"].names ||= [], ["macos", "mac os"]);
    if (m.desktop?.["Windows Desktop"]) addKw(m.desktop["Windows Desktop"].categories ||= [], ["hardware ; desktop"]);
    if (m.desktop?.["Mac Mini"]) addKw(m.desktop["Mac Mini"].names ||= [], ["mac studio"]);
    if (m.allInOne?.["Windows All-in-One"]) addKw(m.allInOne["Windows All-in-One"].categories ||= [], ["hardware ; all in one"]);
    if (m.allInOne?.iMac) addKw(m.allInOne.iMac.categories ||= [], ["hardware ; imac"]);
  }
  if ((r.base || 1) < 3) {
    // Device sales are ignored; computer sheets learn "DC jack", "cable", "board"… as Modular Part.
    r.ignore ||= {}; if (r.ignore.deviceSales === undefined) r.ignore.deviceSales = true;
    // Bare Samsung S-series ("S21 battery") → Misc Android (Ultras keep winning with the longer "s21 ultra" / "s21u").
    const ma = r.models?.phone?.["Misc Android"];
    if (ma) addKw(ma.names ||= [], Array.from({ length: 22 }, (_, i) => `s${i + 8}`));
    for (const sub of ["moduleLaptops", "desktop", "allInOne"]) {
      const d = DEFAULT_BT_RULES.repairs[sub]?.["Modular Part"], l = r.repairs?.[sub]?.["Modular Part"];
      if (d && Array.isArray(l)) addKw(l, d);
    }
  }
  if ((r.base || 1) < 4) {
    r.ignore ||= {};
    addKw(r.ignore.names ||= [], ["phone case", "wallet case", "otterbox", "popsocket", "pop socket", "car mount", "wall charger", "car charger", "charging cable", "lightning cable", "usb c cable", "earbuds", "lens protector", "privacy glass", "accessory"]);
  }
  if ((r.base || 1) < 5) {
    // Console cleaning columns renamed to "Lvl 1/2 Cleaning" (matched by name now anyway); controller "Misc Module" →
    // "Modular Part"; thermal compound SKUs → console Lvl 2 Cleaning; "Xbox Series" (S/X not said) → Series X;
    // PS5 Slim / Pro rows folded into PS5.
    const ren = (o, a, b) => { if (o && a in o && !(b in o)) { o[b] = o[a]; delete o[a]; } };
    const con = r.repairs?.console;
    ren(con, "Cleaning Lvl 1", "Lvl 1 Cleaning"); ren(con, "Cleaning Lvl 2", "Lvl 2 Cleaning");
    if (Array.isArray(con?.["Lvl 2 Cleaning"])) addKw(con["Lvl 2 Cleaning"], ["thermal compound"]);
    ren(r.repairs?.controller, "Misc Module", "Modular Part");
    if (r.defaults?.controller === "Misc Module") r.defaults.controller = "Modular Part";
    const cm = r.models?.console;
    if (cm?.["Xbox Series X"]) addKw(cm["Xbox Series X"].names ||= [], ["xbox series"]);
    if (cm?.PS5) addKw(cm.PS5.names ||= [], ["ps5 slim", "ps5 pro"]);
  }
  r.base = DEFAULT_BT_RULES.base;
  return r;
}
