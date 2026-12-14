# 三国演义 ingest notes

Naming rules for this world. Read before extracting a chapter.

- Language: write keys, names, summaries and titles in simplified Chinese, as the source text does.
- People: `key` is 姓名 (刘备, 曹操). 字 goes in `names` (玄德) and also as a `courtesyName` claim when the chapter states it. Do not list shared titles (丞相, 太师, 主公) as names.
- Emperors: 汉灵帝, 汉少帝, 汉献帝. 陈留王 is a name of 汉献帝 before he takes the throne.
- Places: use the name the text uses for the region or city, typed `Place`. Prefer these names for the main regions when the text means them: 洛阳, 长安, 冀州, 兖州, 徐州, 荆州, 幽州, 青州, 并州, 益州, 西凉, 南阳, 平原, 北海, 江东, 陈留.
- Groups: 黄巾军, 十常侍, and armies or factions named in the text are `Organization`.
- Named weapons, books and seals (传国玉玺) are `Thing`.
- Dates: copy 年号 dates as written (中平六年夏四月). The calendars read them. Leave out relative dates.
- Control of land matters for later simulation. When someone takes, is given or loses a region or city, add a `holder` effect on that place.
- When someone starts to serve a lord, add an `allegiance` effect. When someone dies, add `alive: false`.
