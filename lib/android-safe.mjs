// 🧹 Android Cleaner — built-in "safe apps" list: common apps from well-known companies. An app only counts
// as safe if it also came from an app store (or with the phone) — a copy installed from a file never does,
// since malware sometimes borrows a famous app's name. Admins can add/remove apps (Admin Console → Android
// Cleaner); this list is what "Reset to built-in list" goes back to.
const L = (dev, list) => list.map(([pkg, name]) => ({ pkg, name, dev }));
export const SAFE_APPS_DEFAULT = [
  ...L("Google", [
    ["com.google.android.gm", "Gmail"], ["com.google.android.youtube", "YouTube"], ["com.google.android.apps.maps", "Google Maps"],
    ["com.google.android.apps.photos", "Google Photos"], ["com.google.android.apps.docs", "Google Drive"], ["com.google.android.apps.docs.editors.docs", "Google Docs"],
    ["com.google.android.apps.docs.editors.sheets", "Google Sheets"], ["com.google.android.apps.docs.editors.slides", "Google Slides"], ["com.google.android.calendar", "Google Calendar"],
    ["com.google.android.apps.messaging", "Google Messages"], ["com.google.android.dialer", "Phone by Google"], ["com.google.android.contacts", "Contacts"],
    ["com.google.android.keep", "Google Keep"], ["com.google.android.apps.translate", "Google Translate"], ["com.google.android.apps.youtube.music", "YouTube Music"],
    ["com.google.android.apps.youtube.kids", "YouTube Kids"], ["com.google.android.apps.tachyon", "Google Meet"], ["com.google.android.googlequicksearchbox", "Google"],
    ["com.android.chrome", "Google Chrome"], ["com.google.android.apps.walletnfcrel", "Google Wallet"], ["com.google.android.apps.fitness", "Google Fit"],
    ["com.google.android.apps.chromecast.app", "Google Home"], ["com.google.android.apps.authenticator2", "Google Authenticator"], ["com.google.android.apps.subscriptions.red", "Google One"],
    ["com.google.android.apps.magazines", "Google News"], ["com.google.android.apps.podcasts", "Google Podcasts"], ["com.google.android.apps.classroom", "Google Classroom"],
    ["com.google.android.apps.dynamite", "Google Chat"], ["com.google.ar.lens", "Google Lens"], ["com.google.android.apps.bard", "Google Gemini"],
    ["com.google.android.apps.tasks", "Google Tasks"], ["com.google.android.apps.adm", "Find My Device"], ["com.google.android.play.games", "Google Play Games"],
    ["com.google.android.apps.books", "Google Play Books"], ["com.google.android.videos", "Google TV"], ["com.google.android.apps.googlevoice", "Google Voice"],
    ["com.google.android.apps.youtube.creator", "YouTube Studio"], ["com.google.earth", "Google Earth"], ["com.google.android.inputmethod.latin", "Gboard"],
    ["com.google.android.apps.googleassistant", "Google Assistant"], ["com.google.android.apps.nbu.files", "Files by Google"],
  ]),
  ...L("Meta", [
    ["com.facebook.katana", "Facebook"], ["com.facebook.orca", "Messenger"], ["com.instagram.android", "Instagram"], ["com.whatsapp", "WhatsApp"],
    ["com.whatsapp.w4b", "WhatsApp Business"], ["com.facebook.lite", "Facebook Lite"], ["com.facebook.mlite", "Messenger Lite"], ["com.instagram.barcelona", "Threads"],
    ["com.facebook.pages.app", "Meta Business Suite"], ["com.oculus.twilight", "Meta Horizon"],
  ]),
  ...L("Microsoft", [
    ["com.microsoft.office.outlook", "Outlook"], ["com.microsoft.teams", "Microsoft Teams"], ["com.microsoft.office.officehubrow", "Microsoft 365 Copilot"],
    ["com.microsoft.office.word", "Word"], ["com.microsoft.office.excel", "Excel"], ["com.microsoft.office.powerpoint", "PowerPoint"],
    ["com.microsoft.skydrive", "OneDrive"], ["com.microsoft.office.onenote", "OneNote"], ["com.microsoft.emmx", "Microsoft Edge"],
    ["com.microsoft.bing", "Bing"], ["com.microsoft.copilot", "Copilot"], ["com.azure.authenticator", "Microsoft Authenticator"],
    ["com.microsoft.todos", "Microsoft To Do"], ["com.microsoft.appmanager", "Link to Windows"], ["com.skype.raider", "Skype"],
    ["com.microsoft.xboxone.smartglass", "Xbox"], ["com.microsoft.launcher", "Microsoft Launcher"], ["com.touchtype.swiftkey", "SwiftKey"],
    ["com.linkedin.android", "LinkedIn"], ["com.mojang.minecraftpe", "Minecraft"],
  ]),
  ...L("Amazon", [
    ["com.amazon.mShop.android.shopping", "Amazon Shopping"], ["com.amazon.avod.thirdpartyclient", "Prime Video"], ["com.amazon.mp3", "Amazon Music"],
    ["com.amazon.dee.app", "Amazon Alexa"], ["com.audible.application", "Audible"], ["com.amazon.kindle", "Kindle"], ["com.amazon.clouddrive.photos", "Amazon Photos"],
    ["com.ringapp", "Ring"], ["com.amazon.venezia", "Amazon Appstore"],
  ]),
  ...L("Apple", [["com.apple.android.music", "Apple Music"], ["com.apple.movetoios", "Move to iOS"]]),
  ...L("Social & messaging", [
    ["com.zhiliaoapp.musically", "TikTok"], ["com.ss.android.ugc.trill", "TikTok"], ["com.snapchat.android", "Snapchat"], ["com.twitter.android", "X (Twitter)"],
    ["com.pinterest", "Pinterest"], ["com.reddit.frontpage", "Reddit"], ["org.telegram.messenger", "Telegram"], ["org.thoughtcrime.securesms", "Signal"],
    ["com.discord", "Discord"], ["com.viber.voip", "Viber"], ["us.zoom.videomeetings", "Zoom"], ["com.Slack", "Slack"], ["com.tumblr", "Tumblr"],
    ["com.bereal.ft", "BeReal"], ["com.groupme.android", "GroupMe"], ["kik.android", "Kik"], ["com.nextdoor", "Nextdoor"], ["tv.twitch.android.app", "Twitch"],
    ["com.lemon.lvoverseas", "CapCut"],
  ]),
  ...L("Streaming & music", [
    ["com.netflix.mediaclient", "Netflix"], ["com.spotify.music", "Spotify"], ["com.hulu.plus", "Hulu"], ["com.disney.disneyplus", "Disney+"],
    ["com.wbd.stream", "Max"], ["com.peacocktv.peacockandroid", "Peacock"], ["com.cbs.app", "Paramount+"], ["com.pandora.android", "Pandora"],
    ["tv.pluto.android", "Pluto TV"], ["com.tubitv", "Tubi"], ["com.roku.remote", "Roku"], ["com.soundcloud.android", "SoundCloud"],
    ["com.shazam.android", "Shazam"], ["com.plexapp.android", "Plex"], ["com.sling", "Sling TV"], ["com.espn.score_center", "ESPN"],
  ]),
  ...L("Shopping & food", [
    ["com.ebay.mobile", "eBay"], ["com.walmart.android", "Walmart"], ["com.target.ui", "Target"], ["com.einnovation.temu", "Temu"], ["com.zzkko", "SHEIN"],
    ["com.alibaba.aliexpresshd", "AliExpress"], ["com.etsy.android", "Etsy"], ["com.offerup", "OfferUp"], ["com.contextlogic.wish", "Wish"],
    ["com.mcdonalds.app", "McDonald's"], ["com.starbucks.mobilecard", "Starbucks"], ["com.dd.doordash", "DoorDash"], ["com.ubercab", "Uber"],
    ["com.ubercab.eats", "Uber Eats"], ["me.lyft.android", "Lyft"], ["com.grubhub.android", "Grubhub"], ["com.instacart.client", "Instacart"],
    ["com.chickfila.cfaflagship", "Chick-fil-A"], ["com.airbnb.android", "Airbnb"], ["com.booking", "Booking.com"], ["com.expedia.bookings", "Expedia"],
    ["com.yelp.android", "Yelp"], ["com.zillow.android.zillowmap", "Zillow"],
  ]),
  ...L("Banking & money", [
    ["com.paypal.android.p2pmobile", "PayPal"], ["com.venmo", "Venmo"], ["com.squareup.cash", "Cash App"], ["com.zellepay.zelle", "Zelle"],
    ["com.chase.sig.android", "Chase"], ["com.wf.wellsfargomobile", "Wells Fargo"], ["com.infonow.bofa", "Bank of America"], ["com.konylabs.capitalone", "Capital One"],
    ["com.citi.citimobile", "Citi"], ["com.usaa.mobile.android.usaa", "USAA"], ["com.americanexpress.android.acctsvcs.us", "American Express"],
    ["com.discoverfinancial.mobile", "Discover"], ["com.coinbase.android", "Coinbase"], ["com.robinhood.android", "Robinhood"], ["com.creditkarma.mobile", "Credit Karma"],
    ["com.klarna.android", "Klarna"], ["com.affirm.central", "Affirm"],
  ]),
  ...L("Tools & productivity", [
    ["com.waze", "Waze"], ["com.weather.Weather", "The Weather Channel"], ["com.accuweather.android", "AccuWeather"], ["com.dropbox.android", "Dropbox"],
    ["com.adobe.reader", "Adobe Acrobat"], ["com.adobe.scan.android", "Adobe Scan"], ["com.adobe.lrmobile", "Lightroom"], ["com.adobe.psmobile", "Photoshop Express"],
    ["com.canva.editor", "Canva"], ["com.evernote", "Evernote"], ["com.duolingo", "Duolingo"], ["com.lastpass.lpandroid", "LastPass"],
    ["com.x8bit.bitwarden", "Bitwarden"], ["com.agilebits.onepassword", "1Password"], ["com.nordvpn.android", "NordVPN"], ["com.expressvpn.vpn", "ExpressVPN"],
    ["com.life360.android.safetymapd", "Life360"], ["com.indeed.android.jobsearch", "Indeed"],
  ]),
  ...L("Carriers", [
    ["com.dish.wireless.boostone", "Boost Mobile"], ["com.dish.wireless.boostinfinite", "Boost Infinite"], ["com.tmobile.pr.mytmobile", "T-Mobile"],
    ["com.vzw.hss.myverizon", "My Verizon"], ["com.att.myWireless", "myAT&T"], ["com.mizmowireless.acctmgt", "myCricket"],
  ]),
  ...L("Files & documents", [
    ["com.sec.android.app.myfiles", "My Files (Samsung)"], ["com.sec.android.easyMover", "Smart Switch"], ["com.samsung.android.oneconnect", "SmartThings"],
    ["com.microsoft.office.officelens", "Microsoft Lens - PDF Scanner"], ["com.box.android", "Box"], ["mega.privacy.android.app", "MEGA"],
    ["com.xodo.pdf.reader", "Xodo PDF Reader & Editor"], ["com.grammarly.android.keyboard", "Grammarly Keyboard"],
  ]),
  ...L("Games", [
    ["com.king.candycrushsaga", "Candy Crush Saga"], ["com.supercell.clashofclans", "Clash of Clans"], ["com.supercell.clashroyale", "Clash Royale"],
    ["com.roblox.client", "Roblox"], ["com.innersloth.spacemafia", "Among Us"], ["com.kiloo.subwaysurf", "Subway Surfers"], ["com.nianticlabs.pokemongo", "Pokémon GO"],
    ["com.scopely.monopolygo", "MONOPOLY GO!"], ["com.dts.freefireth", "Free Fire"], ["com.tencent.ig", "PUBG Mobile"], ["com.activision.callofduty.shooter", "Call of Duty: Mobile"],
    ["com.chess", "Chess.com"],
  ]),
];
// Added to the built-in list after admins could already save their own copy: an old saved copy without them
// doesn't mean an admin removed them.
export const SAFE_ADDED_LATER = new Set(SAFE_APPS_DEFAULT.filter(a => a.dev === "Carriers" || a.dev === "Files & documents").map(a => a.pkg));

// 🍎 iOS Cleaner — the same idea for iPhones (App Store bundle IDs). Every app the iOS Cleaner lists came from
// the App Store, so there's no "installed from a file" check here.
export const IOS_SAFE_APPS_DEFAULT = [
  ...L("Google", [
    ["com.google.Gmail", "Gmail"], ["com.google.chrome.ios", "Google Chrome"], ["com.google.Maps", "Google Maps"], ["com.google.ios.youtube", "YouTube"],
    ["com.google.photos", "Google Photos"], ["com.google.GoogleMobile", "Google"], ["com.google.Drive", "Google Drive"], ["com.google.Docs", "Google Docs"],
    ["com.google.ios.youtubemusic", "YouTube Music"], ["com.google.Translate", "Google Translate"], ["com.google.Authenticator", "Google Authenticator"],
    ["com.google.calendar", "Google Calendar"], ["com.google.Chromecast", "Google Home"], ["com.google.ios.youtubekids", "YouTube Kids"], ["com.google.GVDialer", "Google Voice"],
  ]),
  ...L("Meta", [
    ["com.facebook.Facebook", "Facebook"], ["com.facebook.Messenger", "Messenger"], ["com.burbn.instagram", "Instagram"], ["net.whatsapp.WhatsApp", "WhatsApp"],
    ["net.whatsapp.WhatsAppSMB", "WhatsApp Business"], ["com.burbn.barcelona", "Threads"],
  ]),
  ...L("Microsoft", [
    ["com.microsoft.Office.Outlook", "Microsoft Outlook"], ["com.microsoft.Office.Word", "Microsoft Word"], ["com.microsoft.Office.Excel", "Microsoft Excel"],
    ["com.microsoft.Office.Powerpoint", "Microsoft PowerPoint"], ["com.microsoft.officemobile", "Microsoft 365 Copilot"], ["com.microsoft.skype.teams", "Microsoft Teams"],
    ["com.microsoft.skydrive", "OneDrive"], ["com.microsoft.msedge", "Microsoft Edge"], ["com.microsoft.azureauthenticator", "Microsoft Authenticator"],
    ["com.microsoft.bing", "Bing"], ["com.linkedin.LinkedIn", "LinkedIn"], ["com.mojang.minecraftpe", "Minecraft"], ["com.skype.skype", "Skype"],
  ]),
  ...L("Amazon", [
    ["com.amazon.Amazon", "Amazon Shopping"], ["com.amazon.aiv.AIVApp", "Prime Video"], ["com.amazon.echo", "Amazon Alexa"],
    ["com.amazon.mp3.AmazonCloudPlayer", "Amazon Music"], ["com.audible.iphone", "Audible"], ["com.amazon.Lassen", "Kindle"],
  ]),
  ...L("Social & messaging", [
    ["com.zhiliaoapp.musically", "TikTok"], ["com.toyopagroup.picaboo", "Snapchat"], ["com.atebits.Tweetie2", "X"], ["com.reddit.Reddit", "Reddit"],
    ["pinterest", "Pinterest"], ["com.hammerandchisel.discord", "Discord"], ["ph.telegra.Telegraph", "Telegram"], ["org.whispersystems.signal", "Signal"],
    ["us.zoom.videomeetings", "Zoom"],
  ]),
  ...L("Streaming & music", [
    ["com.netflix.Netflix", "Netflix"], ["com.spotify.client", "Spotify"], ["com.hulu.plus", "Hulu"], ["com.disney.disneyplus", "Disney+"],
    ["com.pandora", "Pandora"], ["tv.twitch", "Twitch"], ["com.roku.ios.roku", "Roku"],
  ]),
  ...L("Shopping & food", [
    ["com.walmart.electronics", "Walmart"], ["com.ebay.iphone", "eBay"], ["com.einnovation.temu", "Temu"], ["com.zzkko", "SHEIN"],
    ["com.doordash.DoorDashConsumer", "DoorDash"], ["com.ubercab.UberClient", "Uber"], ["com.ubercab.UberEats", "Uber Eats"], ["com.zimride.instant", "Lyft"],
    ["com.starbucks.mystarbucks", "Starbucks"], ["com.mcdonalds.gma", "McDonald's"],
  ]),
  ...L("Banking & money", [
    ["com.yourcompany.PPClient", "PayPal"], ["com.squareup.cash", "Cash App"], ["net.kortina.labs.Venmo", "Venmo"], ["com.chase", "Chase"],
    ["com.capitalone.enterprisemobilebanking", "Capital One"], ["com.zellepay.zelle", "Zelle"], ["com.creditkarma.mobile", "Credit Karma"], ["com.vilcsak.bitcoin2", "Coinbase"],
  ]),
  ...L("Tools & productivity", [
    ["com.getdropbox.Dropbox", "Dropbox"], ["com.adobe.Adobe-Reader", "Adobe Acrobat Reader"],
  ]),
  ...L("Games", [
    ["com.supercell.magic", "Clash of Clans"], ["com.supercell.scroll", "Clash Royale"], ["com.roblox.robloxmobile", "Roblox"], ["com.king.candycrushsaga", "Candy Crush Saga"],
    ["com.innersloth.amongus", "Among Us"], ["com.kiloo.subwaysurfers", "Subway Surfers"], ["com.nianticlabs.pokemongo", "Pokémon GO"],
  ]),
];
