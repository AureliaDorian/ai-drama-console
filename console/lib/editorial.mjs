import fs from "node:fs/promises";
import path from "node:path";
import { PATHS, atomicWrite, loadProviderConfig } from "./config.mjs";
import { projectPath } from "./projects.mjs";
import { callJsonLLM } from "./llm.mjs";
import { probeVideo } from "./media.mjs";

async function readText(filePath) {
  return fs.readFile(filePath, "utf8").catch(() => "");
}

async function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function cleanMarkdown(value) {
  return String(value || "").replace(/^# .+\n\n状态：.+?\n\n> .+?\n\n/s, "").trim();
}

const SHOT_DIRECTION = {
  "S01-01": {
    function: "冷开场钩子：用“不回家”的信息立即建立失落与悬念。",
    cut: "建议先留 1.5 秒黑场与风雪环境声，再在手机冷光亮起时进入画面。",
    transition: "由黑场淡入；片名可在镜尾淡入。",
    sound: "压低音乐，让消息提示音和环境风声先出现。",
    color: "冷白手机光压住暖黄室内光。",
    text: "片名《江声入旧年》可在 00:06–00:09 轻微淡入。",
  },
  "S01-02": {
    function: "用母亲的热切追问反衬儿子不归，建立家庭关系。",
    cut: "保留完整对话节奏，可在母亲说“第三锅了”之后切。",
    transition: "动作切：收拾碗筷的手引向墙面。",
    sound: "环境声保留锅盖、纸张和火炕室内的生活底噪。",
    color: "暖黄，但饱和度克制。",
    text: "不叠加字幕。",
  },
  "S01-03": {
    function: "把个体失落连接到父辈劳模记忆与三代家庭史。",
    cut: "镜头在全家福上停留稍长，给观众识别照片关系的时间。",
    transition: "可做极轻的叠化，进入院门与风雪。",
    sound: "音乐第一次给低频或弦乐长音。",
    color: "照片区域略降饱和，保留暖光边缘。",
    text: "可短暂标注“1985 / 1998 / 现在”的年代关系，但不抢画面。",
  },
  "S01-04": {
    function: "第一次空间转折：把冷清留在门外，把暖意封在屋里。",
    cut: "插销落锁声必须落在剪辑点上。",
    transition: "硬切，保留门板闭合后的短暂静止。",
    sound: "突出铁插销、踩雪和风声，音乐保持留白。",
    color: "冷蓝暮色为主，门缝暖光作为唯一高光。",
    text: "无。",
  },
  "S01-05": {
    function: "通过搪瓷缸、遗像和车票把怀念与牵挂并置。",
    cut: "车票截图出现后多留半拍，再进入睡眠。",
    transition: "桌面物件动作切到拉棉被。",
    sound: "音乐进入主旋律前奏，声音从环境声过渡到抒情乐句。",
    color: "台灯暖金与窗外冷月共存。",
    text: "车票截图不要额外加字幕，避免重复信息。",
  },
  "S01-06": {
    function: "第一幕收束，形成“屋外风雪、屋内安稳”的情绪落点。",
    cut: "不要过快切走睡颜，让呼吸和风声完成停顿。",
    transition: "叠化进入 1985 年煤油灯。",
    sound: "风声渐低，二人转或旧收音机质感作为年代桥。",
    color: "低亮暖光，避免死黑。",
    text: "无。",
  },
  "S01-07": {
    function: "第二幕开始，从冷调转入记忆中的红火年味。",
    cut: "保持孩子、春联、蒸笼三个视觉重心，不切碎。",
    transition: "由上一镜叠化，色温逐渐升高。",
    sound: "音乐进入更明亮的段落，可加入纸张、研墨、蒸笼环境声。",
    color: "煤油灯暖金，怀旧胶片颗粒。",
    text: "如年代标识存在，安排在画面左上角，2 秒内淡出。",
  },
  "S01-08": {
    function: "展示集体年味和厂矿时代的自豪感。",
    cut: "用秧歌转身或烟花绽放作为音乐重拍切点。",
    transition: "烟火亮度做曝光过渡，接初一白天。",
    sound: "音乐能量最高点，鞭炮与人群声可短暂抬起。",
    color: "红金高光与冷蓝雪地形成强对比。",
    text: "无。",
  },
  "S01-09": {
    function: "从集体年代记忆回到当下人情，画面转晴、转暖。",
    cut: "脚步、拱手、喜鹊起飞可作为三个节拍点。",
    transition: "从远去的喜鹊或人群哈气叠化回室内。",
    sound: "保留踩雪与拜年声，音乐留出呼吸口。",
    color: "清冷 daylight 逐步转暖。",
    text: "无。",
  },
  "S01-10": {
    function: "全片反转：冷清被儿子的归来撞开。",
    cut: "“爸，我们回来了”应先于画面反应半拍进入。",
    transition: "声音先导，再接睁眼与坐起，不提前露脸。",
    sound: "音乐短暂停顿后恢复；行李箱滚轮声必须清晰。",
    color: "黄昏暖橙透纱帘，与前段夜蓝形成转折。",
    text: "无。",
  },
  "S01-11": {
    function: "完成家庭团聚，并把返乡落到电商与产业希望。",
    cut: "保留递手机、接豆包、父亲笑开三个动作。",
    transition: "让手机屏幕与笑意作为进入结尾长镜头的动机。",
    sound: "音乐回到完整主旋律，环境声略退。",
    color: "暖黄室内，肤色自然，不磨皮。",
    text: "“回来，把咱这儿的年货卖出去”如需强调，可做一行小字，不用大字幕。",
  },
  "S01-12": {
    function: "总收束：从一顿饭扩展到黑土地、风电塔与万家灯火。",
    cut: "完整保留后拉长镜头，不在中途插切其他素材。",
    transition: "在风塔与满月之间做轻微叠化，最后淡出。",
    sound: "音乐完成终止或留一个长尾和弦，结尾保留风雪声。",
    color: "暖窗灯与冷蓝雪地平衡，黑土地清晰但有层次。",
    text: "片尾主题或制作署名可在最后 2 秒右下角出现。",
  },
};

function fallbackBrief(context) {
  const timeline = context.videos.map((video, index) => {
    const direction = SHOT_DIRECTION[video.shotId] || {};
    const shot = context.shots.find((item) => item.id === video.shotId) || {};
    return {
      order: index + 1,
      shotId: video.shotId,
      file: video.deliveryFile,
      in: 0,
      out: Number(video.duration || shot.duration || 15),
      scene: shot.scene || "",
      framing: shot.framing || "",
      narrativeFunction: direction.function || "按镜号承接叙事。",
      editInstruction: direction.cut || "保留主体完整动作，不额外加速。",
      transition: direction.transition || "硬切或轻叠化。",
      sound: direction.sound || "跟随音乐节拍，不压过对白与环境声。",
      color: direction.color || "保持写实电影质感与冷暖层次。",
      text: direction.text || "无。",
    };
  });
  return {
    title: "《江声入旧年》剪辑提示词",
    creativeIntent:
      "以东北厂矿家属院的一户普通家庭，串联年味、人口流动与乡村振兴。整体七分烟火、三分岁月沉味；前半冷调克制，后半暖调回升，不刻意卖惨，不做空洞歌颂。",
    editStrategy: [
      "总时长约 180 秒，按 12 个 15 秒素材顺序剪接。",
      "前 90 秒以冷蓝、独处、记忆和守望为主；90 秒后逐层转入暖金、团聚与产业新生。",
      "前半段多用硬切、动作切与声音先导；进入 1985 年记忆后使用轻叠化。",
      "不额外加速素材，保持缓慢、克制的抒情节奏。",
      "片名在冷开场后出现，片尾主题在最后一个长镜头结束前出现。",
    ],
    timeline,
    audio: {
      music: "歌曲成片音轨尚未进入本工作台，剪辑时以用户提供的最终歌曲为准，按乐句而非固定秒点对位。",
      dialogue: "保留“今年不回家”“黏豆包蒸第三锅”“爸，我们回来了”等关键语义。",
      ambience: "风声、冰溜子滴水、踩雪、鞭炮、人群与行李箱滚轮要保留，作为冷暖和年代切换的听觉线索。",
    },
    colorGrade: {
      cold: "00:00–01:30 以冷蓝、低饱和、暖灯局部高光为主。",
      memory: "1985 与厂区年味段落提升暖金色与胶片颗粒。",
      warm: "儿子归来后逐步提升暖橙、绿意和黑土地层次，避免突然变成高饱和。",
    },
    text: {
      title: "《江声入旧年》",
      endCard: "建议片尾保留主题名与制作署名，具体字体由剪辑工程师决定。",
      captions: "如无对白听障字幕要求，不主动添加全片字幕。",
    },
    technical: {
      aspect: "9:16",
      resolution: "720×1280",
      frameRate: "24 fps",
      video: "H.264 High, yuv420p, 8-bit",
      audio: "AAC",
      timeline: "12 镜连续时间线，目标 180 秒",
    },
    risks: context.acceptanceRows
      .filter((row) => !row.ok)
      .map((row) => `${row.id || row.shotId || "未知镜头"} 自动验收未通过，请剪辑前复核关键帧清晰度、人物稳定性和 AI 异常。`),
    deliveryNotes: [
      `优先使用 ${context.deliveryDirectory} 下的高清文件。`,
      "保留环境声和对白，音乐作为主导情绪线。",
      "镜头转场不宜过花，避免破坏克制的年代质感。",
    ],
  };
}

function normalizeModelBrief(value, context) {
  const fallback = fallbackBrief(context);
  const timeline = Array.isArray(value?.timeline) && value.timeline.length
    ? value.timeline
    : fallback.timeline;
  return {
    ...fallback,
    ...value,
    timeline,
    technical: { ...fallback.technical, ...(value?.technical || {}) },
    audio: { ...fallback.audio, ...(value?.audio || {}) },
    colorGrade: { ...fallback.colorGrade, ...(value?.colorGrade || {}) },
    text: { ...fallback.text, ...(value?.text || {}) },
    risks: Array.isArray(value?.risks) ? value.risks : fallback.risks,
    deliveryNotes: Array.isArray(value?.deliveryNotes) ? value.deliveryNotes : fallback.deliveryNotes,
  };
}

function renderMarkdown(brief, context) {
  const timeline = (brief.timeline || []).map((item, index) => {
    return `| ${item.order || index + 1} | ${item.shotId} | \`${item.file}\` | ${Number(item.in ?? 0).toFixed(2)}–${Number(item.out ?? 15).toFixed(2)} | ${item.scene || "—"} | ${item.framing || "—"} | ${String(item.narrativeFunction || "").replaceAll("|", "／")} | ${String(item.editInstruction || "").replaceAll("|", "／")} | ${String(item.transition || "").replaceAll("|", "／")} | ${String(item.sound || "").replaceAll("|", "／")} |`;
  }).join("\n");
  return `# ${brief.title || "剪辑提示词"}

> 项目：${context.projectName}  
> 分析来源：${context.analysisSource}  
> 生成时间：${new Date().toISOString()}  
> 交付目录：\`${context.deliveryDirectory}\`

## 一、创意意图

${brief.creativeIntent || ""}

## 二、剪辑总纲

${(brief.editStrategy || []).map((item) => `- ${item}`).join("\n")}

## 三、镜头时间线

| 顺序 | 镜号 | 推荐文件 | 入点–出点(s) | 场景 | 景别 | 叙事作用 | 剪辑处理 | 转场 | 声音建议 |
|---:|---|---|---:|---|---|---|---|---|---|
${timeline}

## 四、声音设计

- 音乐：${brief.audio?.music || "—"}
- 对白：${brief.audio?.dialogue || "—"}
- 环境声：${brief.audio?.ambience || "—"}

## 五、调色与视觉连续性

- 冷调段落：${brief.colorGrade?.cold || "—"}
- 记忆段落：${brief.colorGrade?.memory || "—"}
- 暖调回归：${brief.colorGrade?.warm || "—"}

## 六、字幕与片头片尾

- 片名：${brief.text?.title || "—"}
- 片尾：${brief.text?.endCard || "—"}
- 字幕：${brief.text?.captions || "—"}

## 七、技术规格

- 画幅：${brief.technical?.aspect || "9:16"}
- 分辨率：${brief.technical?.resolution || "720×1280"}
- 帧率：${brief.technical?.frameRate || "24 fps"}
- 视频：${brief.technical?.video || "H.264 High / yuv420p"}
- 音频：${brief.technical?.audio || "AAC"}
- 时间线：${brief.technical?.timeline || "约 180 秒"}

## 八、交付提醒与风险

${(brief.deliveryNotes || []).map((item) => `- ${item}`).join("\n")}
${(brief.risks || []).length ? `\n${brief.risks.map((item) => `- 风险：${item}`).join("\n")}` : ""}
`;
}

async function collectContext(projectName, { shots, acceptance, sourceInput, requirements }) {
  const scriptPath = projectPath(projectName, "01_剧本分镜", "剧本.md");
  const storyboardPath = projectPath(projectName, "01_剧本分镜", "分镜表.md");
  const deliveryDirectory = projectPath(projectName, "成品");
  const deliveryManifestFile = path.join(deliveryDirectory, "交付清单.json");
  const deliveryManifest = await readJson(deliveryManifestFile, { records: [] });
  let videos = (deliveryManifest.records || [])
    .filter((record) => /\.(mp4|webm|mov|m4v)$/i.test(record.deliveryFile || ""))
    .sort((a, b) =>
      String(a.shot).localeCompare(String(b.shot), "zh-CN", { numeric: true })
      || (a.kind === "高清" ? -1 : 1)
    );
  const high = videos.filter((video) => video.kind === "高清");
  if (high.length) videos = high;
  if (!videos.length) {
    const entries = await fs.readdir(deliveryDirectory, { withFileTypes: true }).catch(() => []);
    videos = entries
      .filter((entry) => entry.isFile() && /\.(mp4|webm|mov|m4v)$/i.test(entry.name))
      .map((entry) => ({
        shot: (entry.name.match(/S\d{2}-\d{2}/) || [])[0] || "未分镜",
        deliveryFile: entry.name,
        duration: 15,
        width: 720,
        height: 1280,
      }))
      .sort((a, b) => a.shot.localeCompare(b.shot, "zh-CN", { numeric: true }));
  }
  if (!videos.length) {
    throw new Error("S4 剪辑分析需要成品目录中的最终视频，请先完成视频交付打包");
  }
  for (const video of videos) {
    if (!video.duration) {
      const probe = await probeVideo(path.join(deliveryDirectory, video.deliveryFile)).catch(() => null);
      if (probe) Object.assign(video, probe, { duration: probe.duration });
    }
  }
  videos = videos.map((video) => ({
    ...video,
    shotId: video.shotId || video.shot || "",
  }));
  return {
    projectName,
    sourceInput: String(sourceInput || ""),
    requirements: requirements || {},
    script: cleanMarkdown(await readText(scriptPath)),
    storyboard: cleanMarkdown(await readText(storyboardPath)),
    shots,
    acceptanceRows: acceptance.rows || [],
    acceptanceSummary: {
      passed: acceptance.passed,
      total: acceptance.total,
    },
    deliveryDirectory,
    videos,
  };
}

export async function generateEditingPrompt(projectName, {
  shots,
  acceptance,
  sourceInput,
  requirements,
  log = () => {},
}) {
  const context = await collectContext(projectName, {
    shots,
    acceptance,
    sourceInput,
    requirements,
  });
  let brief = null;
  let analysisSource = "rules-fallback";
  let providerInfo = null;

  try {
    const provider = await loadProviderConfig("deepseek");
    providerInfo = {
      id: provider.id,
      model: provider.model,
      baseUrl: provider.baseUrl,
      configured: Boolean(provider.apiKey),
    };
    if (provider.apiKey) {
      log("info", `使用 ${provider.label} 分析剧本、分镜、创作意图和最终视频清单`);
      const { json, usage } = await callJsonLLM({
        provider,
        stream: false,
        system: `你是资深电影/短视频剪辑导演。请综合分析创意意图、剧本、分镜三字段提示词、最终视频文件清单和验收结果，输出可执行的剪辑提示词。只输出 JSON，不要 Markdown 代码围栏。必须返回：
{
  "title":"剪辑提示词标题",
  "creativeIntent":"对用户创作意图的凝练",
  "editStrategy":["剪辑总策略"],
  "timeline":[{"order":1,"shotId":"S01-01","file":"文件名","in":0,"out":15,"scene":"","framing":"","narrativeFunction":"","editInstruction":"","transition":"","sound":"","color":"","text":""}],
  "audio":{"music":"","dialogue":"","ambience":""},
  "colorGrade":{"cold":"","memory":"","warm":""},
  "text":{"title":"","endCard":"","captions":""},
  "technical":{"aspect":"9:16","resolution":"720×1280","frameRate":"24 fps","video":"H.264 High / yuv420p","audio":"AAC","timeline":"约 180 秒"},
  "risks":["风险"],
  "deliveryNotes":["给剪辑工程师的执行提醒"]
}
时间线必须覆盖交付清单中的每个镜头，文件必须使用实际交付文件名。不要虚构音乐、台词或镜头。`,
        user: JSON.stringify({
          project: projectName,
          creativeIntentSource: context.sourceInput,
          requirements: context.requirements,
          script: context.script,
          storyboard: context.storyboard,
          shots: context.shots.map((shot) => ({
            id: shot.id,
            scene: shot.scene,
            framing: shot.framing,
            duration: shot.duration,
            prompt: shot.prompt,
            promptMotion: shot.promptMotion,
          })),
          finalVideos: context.videos,
          acceptance: context.acceptanceSummary,
        }),
        temperature: 0.25,
        maxTokens: 14000,
        log: () => {},
      });
      brief = normalizeModelBrief(json, { ...context, analysisSource: "DeepSeek" });
      analysisSource = `DeepSeek / ${provider.model}`;
      log("success", `DeepSeek 剪辑分析完成，tokens=${usage?.total_tokens ?? "未知"}`);
    } else {
      log("warn", "DeepSeek API Key 未配置，剪辑提示词使用本地规则分析降级");
    }
  } catch (error) {
    log("warn", `DeepSeek 剪辑分析失败，改用规则分析：${error.message}`);
  }

  const analysisContext = { ...context, analysisSource };
  if (!brief) {
    brief = fallbackBrief(analysisContext);
    analysisSource = "rules-fallback";
  }
  const videoByShot = new Map(context.videos.map((video) => [video.shot, video]));
  brief.timeline = (brief.timeline || []).map((item, index) => {
    const video = videoByShot.get(item.shotId) || context.videos[index] || null;
    return {
      ...item,
      order: index + 1,
      shotId: video?.shot || item.shotId || "",
      file: video?.deliveryFile || item.file || "",
      in: Math.max(0, Number(item.in ?? 0)),
      out: Math.max(0, Number(item.out ?? video?.duration ?? 15)),
    };
  });
  const prompt = {
    version: 1,
    project: projectName,
    generatedAt: new Date().toISOString(),
    analysisSource,
    provider: providerInfo,
    creativeIntentSource: context.sourceInput,
    requirements: context.requirements,
    acceptance: context.acceptanceSummary,
    deliveryDirectory: context.deliveryDirectory,
    videos: context.videos,
    brief,
  };
  const markdown = renderMarkdown(brief, { ...analysisContext, analysisSource });
  const taskDir = projectPath(projectName, "03_任务单");
  const markdownPath = path.join(taskDir, "剪辑提示词.md");
  const jsonPath = path.join(taskDir, "剪辑提示词.json");
  await atomicWrite(markdownPath, markdown);
  await atomicWrite(jsonPath, `${JSON.stringify(prompt, null, 2)}\n`);
  return {
    prompt,
    markdown,
    markdownPath,
    jsonPath,
    analysisSource,
    providerInfo,
    deliveryCount: context.videos.length,
  };
}
