import type { Translator } from '../types/index.js';

const labels: Record<string, Record<string, string>> = {
    'zh-CN': {
        'Auto Select': '⚡ 自动选择', 'Node Select': '🚀 节点选择', 'Fall Back': '🐟 漏网之鱼', 'Manual Switch': '🖐️ 手动切换',
        'Ad Block': '🛑 广告拦截', 'AI Services': '💬 AI 服务', 'Bilibili': '📺 哔哩哔哩', 'Youtube': '📹 油管视频', 'Google': '🔍 谷歌服务',
        'Private': '🏠 私有网络', 'Location:CN': '🔒 国内服务', 'Telegram': '📲 电报消息', 'Github': '🐱 Github', 'Microsoft': 'Ⓜ️ 微软服务',
        'Apple': '🍏 苹果服务', 'Social Media': '🌐 社交媒体', 'Streaming': '🎬 流媒体', 'Gaming': '🎮 游戏平台', 'Education': '📚 教育资源',
        'Financial': '💰 金融服务', 'Cloud Services': '☁️ 云服务', 'Non-China': '🌐 非中国', 'GLOBAL': 'GLOBAL',
    },
    'en-US': {
        'Auto Select': '⚡ Auto Select', 'Node Select': '🚀 Node Select', 'Fall Back': '🐟 Fall Back', 'Manual Switch': '🖐️ Manual Switch',
        'Ad Block': '🛑 Ad Blocking', 'AI Services': '💬 AI Services', 'Bilibili': '📺 Bilibili', 'Youtube': '📹 Youtube', 'Google': '🔍 Google Services',
        'Private': '🏠 Private Network', 'Location:CN': '🔒 China Services', 'Telegram': '📲 Telegram', 'Github': '🐱 Github', 'Microsoft': 'Ⓜ️ Microsoft Services',
        'Apple': '🍏 Apple Services', 'Social Media': '🌐 Social Media', 'Streaming': '🎬 Streaming', 'Gaming': '🎮 Gaming Platform', 'Education': '📚 Education Resources',
        'Financial': '💰 Financial Services', 'Cloud Services': '☁️ Cloud Services', 'Non-China': '🌐 Non-China', 'GLOBAL': 'GLOBAL',
    },
    fa: {
        'Auto Select': '⚡ انتخاب خودکار', 'Node Select': '🚀 انتخاب نود', 'Fall Back': '🐟 فال بک', 'Manual Switch': '🖐️ Manual Switch',
        'Ad Block': '🛑 مسدودسازی تبلیغات', 'AI Services': '💬 سرویس‌های هوش مصنوعی', 'Bilibili': '📺 بیلی‌بیلی', 'Youtube': '📹 یوتیوب', 'Google': '🔍 سرویس‌های گوگل',
        'Private': '🏠 شبکه خصوصی', 'Location:CN': '🔒 سرویس‌های چین', 'Telegram': '📲 تلگرام', 'Github': '🐱 گیت‌هاب', 'Microsoft': 'Ⓜ️ سرویس‌های مایکروسافت',
        'Apple': '🍏 سرویس‌های اپل', 'Social Media': '🌐 شبکه‌های اجتماعی', 'Streaming': '🎬 استریمینگ', 'Gaming': '🎮 پلتفرم بازی', 'Education': '📚 منابع آموزشی',
        'Financial': '💰 سرویس‌های مالی', 'Cloud Services': '☁️ سرویس‌های ابری', 'Non-China': '🌐 خارج از چین', 'GLOBAL': 'GLOBAL',
    },
    ru: {
        'Auto Select': '⚡ Автовыбор', 'Node Select': '🚀 Выбор узла', 'Fall Back': '🐟 Резерв', 'Manual Switch': '🖐️ Ручное переключение',
        'Ad Block': '🛑 Блокировка рекламы', 'AI Services': '💬 AI-сервисы', 'Bilibili': '📺 Bilibili', 'Youtube': '📹 YouTube', 'Google': '🔍 Сервисы Google',
        'Private': '🏠 Локальная сеть', 'Location:CN': '🔒 Сервисы Китая', 'Telegram': '📲 Telegram', 'Github': '🐱 GitHub', 'Microsoft': 'Ⓜ️ Сервисы Microsoft',
        'Apple': '🍏 Сервисы Apple', 'Social Media': '🌐 Соцсети', 'Streaming': '🎬 Стриминг', 'Gaming': '🎮 Игры', 'Education': '📚 Образование',
        'Financial': '💰 Финансы', 'Cloud Services': '☁️ Облачные сервисы', 'Non-China': '🌐 Не Китай', 'GLOBAL': 'GLOBAL',
    },
};

export const translations: Record<string, unknown> = labels;

export function resolveLanguage(lang: string): string {
    if (labels[lang]) return lang;
    const lower = String(lang || '').toLowerCase();
    if (lower.startsWith('en')) return 'en-US';
    if (lower.startsWith('fa')) return 'fa';
    if (lower.startsWith('ru')) return 'ru';
    return 'zh-CN';
}

export function createTranslator(lang: string): Translator {
    const active = resolveLanguage(lang);
    return (key: string) => {
        if (key.startsWith('outboundNames.')) {
            const name = key.slice('outboundNames.'.length);
            return labels[active]?.[name] ?? name;
        }
        return key;
    };
}
