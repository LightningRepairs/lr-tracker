// Starting keyword rules for auto book time (admin-editable afterwards; stored in settings "book_time_rules").
// See lib/btmatch.mjs for the keyword syntax:  word = start of a word,  *word = anywhere,  longest keyword wins.
const tiers = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [`Tier ${i + 1} Software`, [`tier ${i + 1}`]]));
const tune = { "Tuneup/Lvl 1": ["tune up", "tuneup", "hardware tuneup", "lvl 1 clean", "level 1 clean", "basic cleaning"],
  "Liquid/Lvl 2": ["liquid", "liquid damage", "water damage", "corrosion", "ultrasonic", "deep clean", "lvl 2 clean", "level 2 clean"] };

export const DEFAULT_BT_RULES = {
  v: 1,
  // Software services priced on the tier ladder: the closest price picks the tier.
  tierPrices: [59.99, 119.99, 179.99, 239.99, 299.99],
  // A line whose name has one of these is an add-on (never the main repair unless it's the only one).
  addonKeywords: ["add on", "zsu"],
  // Catch-all repair per sheet: unrecognized parts / bundles count as this ADD-ON (never as the main repair).
  defaults: {
    phone: "Modular Part", tablet: "Modular Part", watch: "Modular Part", c_music_player: "Modular Part", handheld: "Modular Part",
    console: "Modular Part", controller: "Misc Module", moduleLaptops: "Modular Part", desktop: "Modular Part", allInOne: "Modular Part",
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
    categories: ["sale", "coupon", "deposit", "partner", "rush fee"],
    names: ["coupon", "deposit", "bench fee", "shipping", "usps", "rush fee", "gift card", "mileage", "loaner",
      "processing fee", "mobile fee", "mwtp", "screw", "tempered glass", "protector", "aux", "usb c headphone", "sata cable", "magnetic case", "adventurer case"],
  },
  models: {
    phone: {
      "iPhone 15≥": { names: ["iphone 15", "iphone 15 plus", "iphone 16", "iphone 17", "iphone air", "ip15", "ip15pl", "ip16", "ip17", "ipair"] },
      "iPhone ≤15 Pro": { names: ["iphone", "iphone 15 pro", "ip6", "ip7", "ip8", "ipx", "ipse", "ip11", "ip12", "ip13", "ip14", "ip15p", "ip15pm"], categories: ["phone ; iphone"] },
      "Samsung Ultra": { names: [20, 21, 22, 23, 24, 25, 26, 27, 28, 29].flatMap(n => [`s${n} ultra`, `s${n}u`]) },
      "Misc Android": { names: ["samsung", "galaxy", "galaxy note", "note 8", "note 9", "note 10", "note 20", "z fold", "z flip", "pixel", "motorola", "moto", "oneplus", "doogee", "ulefone", "tcl", "nokia", "android"], categories: ["phone ; samsung", "phone ; other", "phone ; android", "phone ; google"] },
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
      "Xbox Series X": { names: ["series x", "xbox series x", "xbsx", "xsx"] },
      "Xbox Series S": { names: ["series s", "xbox series s", "xbss", "xss"] },
      "Xbox One": { names: ["xbox one", "xb1"] },
      "PS5": { names: ["ps5", "playstation 5"] },
      "PS5 Slim": { names: ["ps5 slim"] },
      "PS5 Pro": { names: ["ps5 pro"] },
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
      "Laptop": { names: ["laptop", "notebook", "chromebook"] },
      "<2015 Macbook": { names: ["macbook 2008", "macbook 2009", "macbook 2010", "macbook 2011", "macbook 2012", "macbook 2013", "macbook 2014", "macbook 2015", "a1278", "a1286", "a1297", "a1398", "a1425", "a1465", "a1466", "a1502"] },
      "2016> Macbook": { names: ["macbook"] },
    },
    desktop: {
      "Windows Desktop": { names: ["desktop", "gaming pc", "windows pc", "tower"] },
      "Mac Mini": { names: ["mac mini"] },
    },
    allInOne: {
      "Windows All-in-One": { names: ["all in one", "aio pc"] },
      "iMac": { names: ["imac"] },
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
      "Software": ["software", "osu", "system update", "firmware"],
    },
    console: {
      "Port": ["hdmi", "port", "*hdmi"],
      "PSU": ["psu", "power supply"],
      "PCB Repair": ["pcb", "solder", "soldering", "apu", "reflow", "ic", "*hdmiic"],
      "Modular Part": ["fan", "disc drive", "drive", "button", "board", "flex", "ssd", "shell", "cooler", "module", "socket", "connect", "battery"],
      "Cleaning Lvl 1": ["cleaning", "clean"],
      "Cleaning Lvl 2": ["deep clean", "lvl 2 clean", "level 2 clean", "thermal paste", "repaste"],
      "Software": ["software", "osu", "system update", "firmware"],
    },
    controller: {
      "TMR Mod": ["tmr", "hall effect"],
      "Misc Solder": ["solder", "soldering", "joystick", "stick drift", "drift", "trigger"],
      "Misc Module": ["module", "rail", "slider", "bumper", "button", "shell", "battery", "jack", "flex", "board"],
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
      "Modular Part": ["fan", "ram", "port", "speaker", "webcam", "wifi", "trackpad", "touchpad"],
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
      "Modular Part": ["fan", "gpu", "graphics card", "wifi card", "cmos", "cr2032"],
      "Lvl 1 Cleaning": ["cleaning", "basic cleaning", "clean"],
      "Lvl 2 Cleaning": ["deep clean", "thermal compound", "thermal paste", "repaste"],
      ...tiers(5),
    },
    allInOne: {
      "Screen": ["screen", "screen repair", "lcd", "display"],
      "SSD + OS": ["ssd", "hdd", "hard drive"],
      "PCB Repair": ["pcb", "solder", "soldering"],
      "MOBO Replacement": ["motherboard", "logic board"],
      "Modular Part": ["fan", "ram", "power supply", "speaker"],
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
    { label: "Software services (tier by price)", keywords: ["data transfer", "data recovery", "data backup", "malware", "malware scans", "virus", "restore", "password", "reinstall", "os install", "bitlocker", "software tuneup", "software tune up"], repair: "@tier" },
  ],
};
