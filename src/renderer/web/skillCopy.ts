const zh = {
  webKitMarketNotice: '打开后会访问网易有道的公开套件目录，无需登录。如果已设置自定义目录，将只使用该目录。',
  webKitMarketOpen: '打开套件目录',
  webKitMarketFailed: '暂时无法加载套件目录，请重试。',
  webEmailCheckFailed: '无法连接，请检查邮箱授权码、服务器地址、端口和加密设置。',
  webEmailPassword: '授权码保存在本机服务的邮箱配置文件中。修改邮箱地址、服务器或加密设置后需要重新输入。',
  webEmailSaved: '已保存，输入新授权码可替换',
  webSkillMarketNotice: '打开后会访问网易有道的公开技能目录，无需登录。如果已设置自定义目录，将只使用该目录。',
  webSkillMarketOpen: '打开技能目录',
  webSkillMarketEmpty: '未能加载技能或目录为空。',
  webSkillInvalid: '技能包无效，请检查目录结构和 SKILL.md。',
  webSkillMissing: '找不到 SKILL.md，请选择包含技能的目录或 ZIP 文件。',
  webSkillLarge: '技能包超过大小限制。ZIP 最大 32 MB，解压后最大 80 MB，单个文件最大 16 MB。',
  webSkillExpired: '安装确认已过期，请重新导入技能。',
  webSkillSource: '请填写公开 GitHub 仓库、技能子目录、ClawHub 技能链接或公开 npm 包名。',
  webSkillNpmHint: '也可输入公开 npm 包名，支持指定精确版本或标签，例如 @scope/skill@1.0.0。',
};

const en: Record<keyof typeof zh, string> = {
  webKitMarketNotice: 'Opening the catalog contacts the public NetEase Youdao kit directory without signing in. If a custom directory is configured, only that directory is used.',
  webKitMarketOpen: 'Open kit catalog',
  webKitMarketFailed: 'Could not load the kit catalog. Please try again.',
  webEmailCheckFailed: 'Connection failed. Check the app password, host, port and encryption settings.',
  webEmailPassword: 'App passwords are saved in the local service’s email configuration file. Re-enter the password after changing the address, server or encryption settings.',
  webEmailSaved: 'Saved. Type a new password to replace it.',
  webSkillMarketNotice: 'Opening the catalog contacts the public NetEase Youdao skill directory without signing in. If a custom directory is configured, only that directory is used.',
  webSkillMarketOpen: 'Open skill catalog',
  webSkillMarketEmpty: 'The catalog was empty or could not be loaded.',
  webSkillInvalid: 'Invalid skill package. Check the folder structure and SKILL.md.',
  webSkillMissing: 'No SKILL.md found. Choose a folder or ZIP containing a skill.',
  webSkillLarge: 'Skill package too large. Maximum 32 MB zipped, 80 MB unpacked and 16 MB per file.',
  webSkillExpired: 'The installation request expired. Import the skill again.',
  webSkillSource: 'Enter a public GitHub repository, skill subdirectory, ClawHub skill URL, or public npm package name.',
  webSkillNpmHint: 'You can also enter a public npm package name with an optional exact version or tag, such as @scope/skill@1.0.0.',
};

export const skillCopy = { zh, en };
