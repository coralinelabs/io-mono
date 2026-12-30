import { codeButtons } from "../src/chat.ts";
import { ICON } from "../src/icons.ts";
import { html } from "../src/page.ts";
import { md } from "../src/text.ts";
import { type Specimen, tr } from "./shared.ts";

// Keep the specimen's script intact when the surrounding gallery changes locale.
function disclosure(
  root: HTMLElement,
  lang: "ru" | "zh",
  heading: string,
  label: string,
  help: string,
) {
  html(
    root,
    `<div class="long-label" lang="${lang}">
      <h3>${heading}</h3>
      <details><summary><span>${label}</span>${ICON.next}</summary><p>${help}</p></details>
    </div>`,
  );
}

function reply(root: HTMLElement, text: string) {
  html(
    root,
    `<div class="column gallery-thread stress-thread">
      <div class="b cora"><div class="say">${md(text)}</div></div>
    </div>`,
  );
  codeButtons(root.querySelectorAll<HTMLPreElement>(".say pre"));
}

// Fences keep the URL inert and preserve the original 180 characters on copy.
function address(
  root: HTMLElement,
  message: string,
  prefix: string,
  suffix = "",
) {
  const text = prefix.padEnd(180 - suffix.length, "e9a42d1b650c83f7") + suffix;
  reply(root, `${message}\n\n~~~\n${text}\n~~~`);
}

export const typography: Specimen[] = [
  {
    id: "long-ru",
    title: tr("Russian labels", "Длинные подписи", "俄语长标签"),
    keywords: "ru russian cyrillic i18n long labels multilingual",
    render: (root) =>
      disclosure(
        root,
        "ru",
        "Автоматическая синхронизация результатов гидро&shy;метеорологических наблюдений между береговыми станциями",
        "Как восстановить последовательность ежечасных измерений уровня воды после продолжительного отключения оборудования на северной наблюдательной площадке?",
        "Откройте журнал станции и выберите период отключения. Сверьте время последней записи с резервной копией, а затем импортируйте недостающие измерения.",
      ),
  },
  {
    id: "long-zh",
    title: tr("Chinese labels", "Подписи на китайском", "中文长标签"),
    keywords: "zh chinese cjk han i18n long labels multilingual",
    render: (root) =>
      disclosure(
        root,
        "zh",
        "沿海潮位观测站历史监测数据批量导入与跨区域自动同步设置",
        "如何在北岸观测站设备长时间断电、网络连接中断且部分记录缺少时间戳的情况下，按原始采集顺序恢复所有潮位数据，并确保系统不会覆盖其他观测站已经校验过的历史记录？",
        "在观测站日志中选择断电时段，然后对照备份核实最后一次采集时间。仅导入缺失的观测记录，待人工确认时间戳后再同步。",
      ),
  },
  {
    id: "long-path",
    title: tr(
      "File path · 180 characters",
      "Путь к файлу · 180 знаков",
      "文件路径 · 180 字符",
    ),
    keywords: "unbroken filename path wrap copy length",
    render: (root) =>
      address(
        root,
        tr(
          "I saved the station archive here.",
          "Архив станции сохранён здесь.",
          "已将观测站档案保存至此处。",
        ),
        "/Harbor/NorthPier/exports/2026/05/observations-",
        ".csv",
      ),
  },
  {
    id: "long-url",
    title: tr("URL · 180 characters", "URL · 180 знаков", "网址 · 180 字符"),
    keywords: "unbroken url address wrap copy length",
    render: (root) =>
      address(
        root,
        tr(
          "Here’s the export URL.",
          "Ссылка для выгрузки готова.",
          "这是导出链接。",
        ),
        "https://harbor.example/exports?station=NorthPier&snapshot=",
      ),
  },
  {
    id: "mixed-script",
    title: tr(
      "Mixed scripts & code",
      "Разные алфавиты и код",
      "混合文字与行内代码",
    ),
    keywords: "cjk latin inline code chinese english bilingual",
    render: (root) =>
      reply(
        root,
        `## ${tr("Station names", "Названия станций", "观测站名称")}

北码头（North Pier）与 **South Jetty** 共用 \`Asia/Shanghai\` 时区。CSV 文件保留 \`站点_ID\` 和 \`height_m\` 两列。

${
          tr("Example", "Пример", "示例")
        } · \`report.get("北码头")?.height_m\` → **3.62 m**`,
      ),
  },
  {
    id: "nested-notes",
    title: tr("Nested field notes", "Вложенные заметки", "嵌套观测笔记"),
    keywords: "nested lists table blockquotes markup document",
    render: (root) =>
      reply(
        root,
        `1. **${tr("May survey", "Майские замеры", "五月勘测")}**
   - ${tr("Outer harbour", "Внешняя гавань", "外港")}
     - ${tr("North pier", "Северный пирс", "北码头")}
       > ${tr("Station log", "Журнал станции", "观测站日志")}
       > > ${tr("Heights in metres.", "Высота в метрах.", "高度单位为米。")}
       > >
       > > | ${tr("Date", "Дата", "日期")} | 06:00 | 12:00 | 18:00 |
       > > | --- | ---: | ---: | ---: |
       > > | 05/12 | 0.42 | 2.85 | **3.62** |
       > > | 05/13 | 0.63 | 2.12 | 3.28 |
2. ${
          tr(
            "Check the peak against the tide chart.",
            "Сверить пик с таблицей приливов.",
            "对照潮汐表检查峰值。",
          )
        }`,
      ),
  },
];
