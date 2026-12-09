import { api, db, InputFile } from 'sdk';
import { eq } from 'sdk/db';
import { custom_buttons } from '../schema.js';

function escapeHtml(str = '') {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function trimEntities(entities, maxLen) {
    if (!Array.isArray(entities)) return undefined;
    return entities
        .filter(e => e.offset < maxLen)
        .map(e => (e.offset + e.length > maxLen ? { ...e, length: maxLen - e.offset } : e));
}

// 1. محرك استخراج وبناء الأزرار {{1,2|3}}
export async function parseAndBuildKeyboard(text) {
    let cleanText = text || '';
    let replyMarkup = null;

    const btnRegex = /\{\{([A-Za-z0-9_,|\s]+)\}\}/;
    const match = cleanText.match(btnRegex);
    if (match) {
        cleanText = cleanText.replace(match[0], '').trim();
        const layoutStr = match[1].replace(/\s/g, '');
        const rows = layoutStr.split('|');
        const inline_keyboard = [];

        for (const row of rows) {
            if (!row) continue;
            const btnIds = row.split(',');
            const kbRow = [];

            for (const id of btnIds) {
                if (!id) continue;
                const btnRecord = await db.select().from(custom_buttons).where(eq(custom_buttons.btnId, id)).get();
                if (btnRecord) {
                    let btnObj = { text: btnRecord.name };

                    if (btnRecord.color === 'r') btnObj.style = 'danger';
                    else if (btnRecord.color === 'b') btnObj.style = 'primary';
                    else if (btnRecord.color === 'g') btnObj.style = 'success';

                    if (btnRecord.emojiId && btnRecord.emojiId !== 'none' && btnRecord.emojiId !== 'null') {
                        btnObj.icon_custom_emoji_id = btnRecord.emojiId;
                    }

                    if (btnRecord.btnType === 'url') {
                        let urlStr = btnRecord.content;
                        if (!urlStr.startsWith('http') && !urlStr.startsWith('tg://')) urlStr = 'https://' + urlStr;
                        btnObj.url = urlStr;
                    } else if (btnRecord.btnType === 'copy') {
                        btnObj.copy_text = { text: btnRecord.content };
                    } else if (btnRecord.btnType === 'callback_data' || btnRecord.btnType === 'cb') {
                        btnObj.callback_data = `brep_${btnRecord.btnId}`;
                    }
                    kbRow.push(btnObj);
                }
            }
            if (kbRow.length > 0) inline_keyboard.push(kbRow);
        }
        if (inline_keyboard.length > 0) replyMarkup = { inline_keyboard };
    }

    if (!cleanText || cleanText.trim() === '') {
        cleanText = '\u200b';
    }

    return { cleanText, replyMarkup };
}

// فحص ما إذا كانت الكتلة لا تزال تحتوي على نص أو وسائط بعد حذف {{...}}
function hasVisibleContent(node) {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(hasVisibleContent);
    for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'is_rtl' || key === 'entities' || key === 'language') continue;
        if (['file_id', 'media', 'photo', 'video', 'animation', 'document', 'audio', 'voice', 'voice_note', 'sticker'].includes(key) && node[key]) {
            return true;
        }
        const val = node[key];
        if (typeof val === 'string' && val.trim().length > 0) return true;
        if (typeof val === 'object' && val !== null && hasVisibleContent(val)) return true;
    }
    return false;
}

// معالجة أزرار الكيبورد داخل الـ Rich Message
async function processRichMessageButtons(richMsg, extraText = '') {
    if (!richMsg) return { cleanedRich: richMsg, replyMarkup: null };
    const copy = JSON.parse(JSON.stringify(richMsg));
    let foundTag = null;
    const btnRegex = /\{\{([A-Za-z0-9_,|\s]+)\}\}/;
    const modifiedBlocks = new Set();

    function walk(node, topBlockIdx = null) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (let i = node.length - 1; i >= 0; i--) {
                walk(node[i], topBlockIdx);
            }
            return;
        }
        for (const key of Object.keys(node)) {
            if (['type', 'id', 'file_id', 'url'].includes(key)) continue;
            const val = node[key];
            if (typeof val === 'string') {
                const m = val.match(btnRegex);
                if (m) {
                    if (!foundTag) foundTag = m[0];
                    node[key] = val.replace(btnRegex, '').trimEnd();
                    if (Array.isArray(node.entities)) {
                        node.entities = trimEntities(node.entities, node[key].length);
                    }
                    if (topBlockIdx !== null) modifiedBlocks.add(topBlockIdx);
                }
            } else if (typeof val === 'object' && val !== null) {
                walk(val, topBlockIdx);
            }
        }
    }

    if (Array.isArray(copy.blocks)) {
        for (let i = copy.blocks.length - 1; i >= 0; i--) {
            walk(copy.blocks[i], i);
        }
        if (copy.blocks.length > 1 && modifiedBlocks.size > 0) {
            copy.blocks = copy.blocks.filter((block, idx) => !modifiedBlocks.has(idx) || hasVisibleContent(block));
        }
    } else {
        walk(copy);
    }

    if (!foundTag && extraText) {
        const m = extraText.match(btnRegex);
        if (m) foundTag = m[0];
    }

    let replyMarkup = null;
    if (foundTag) {
        const parsed = await parseAndBuildKeyboard(foundTag);
        replyMarkup = parsed.replyMarkup;
    }

    return { cleanedRich: copy, replyMarkup };
}

// استخراج file_id الصافي من أي كائن وسائط أو مصفوفة PhotoSize
function extractFileId(mediaProp) {
    if (!mediaProp) return null;
    if (typeof mediaProp === 'string') return mediaProp;
    if (Array.isArray(mediaProp) && mediaProp.length > 0) {
        const best = mediaProp[mediaProp.length - 1];
        return best?.file_id || best?.media || null;
    }
    if (typeof mediaProp === 'object') {
        return mediaProp.media || mediaProp.file_id || null;
    }
    return null;
}

// تحويل كل كتلة (بما في ذلك الكتل المتداخلة داخل collage و slideshow) إلى InputRichBlock قياسي
function normalizeRichBlock(block) {
    if (!block || typeof block !== 'object') return block;

    const cleanCaption = (block.caption && hasVisibleContent(block.caption)) ? block.caption : undefined;

    // 1. معالجة الكتل الحاوية (مثل collage أو slideshow) بشكل تكراري (Recursive)
    if (Array.isArray(block.blocks)) {
        const cloned = {
            ...block,
            blocks: block.blocks.map(normalizeRichBlock)
        };
        if (cleanCaption) cloned.caption = cleanCaption;
        else delete cloned.caption;
        return cloned;
    }

    // 2. معالجة كتلة الصور InputRichBlockPhoto -> InputMediaPhoto
    if (block.type === 'photo' || block.photo) {
        const fileId = extractFileId(block.photo || block.media);
        if (fileId) {
            const res = {
                type: 'photo',
                photo: { type: 'photo', media: fileId }
            };
            if (cleanCaption) res.caption = cleanCaption;
            return res;
        }
    }

    // 3. معالجة كتلة الفيديو InputRichBlockVideo -> InputMediaVideo
    if (block.type === 'video' || block.video) {
        const fileId = extractFileId(block.video || block.media);
        if (fileId) {
            const res = {
                type: 'video',
                video: { type: 'video', media: fileId }
            };
            if (cleanCaption) res.caption = cleanCaption;
            return res;
        }
    }

    // 4. معالجة كتلة الصور المتحركة InputRichBlockAnimation -> InputMediaAnimation
    if (block.type === 'animation' || block.animation) {
        const fileId = extractFileId(block.animation || block.media);
        if (fileId) {
            const res = {
                type: 'animation',
                animation: { type: 'animation', media: fileId }
            };
            if (cleanCaption) res.caption = cleanCaption;
            return res;
        }
    }

    // 5. معالجة كتلة الصوتيات InputRichBlockAudio -> InputMediaAudio
    if (block.type === 'audio' || block.audio) {
        const fileId = extractFileId(block.audio || block.media);
        if (fileId) {
            const res = {
                type: 'audio',
                audio: { type: 'audio', media: fileId }
            };
            if (cleanCaption) res.caption = cleanCaption;
            return res;
        }
    }

    // 6. معالجة كتلة الملفات InputRichBlockDocument -> InputMediaDocument
    if (block.type === 'document' || block.document) {
        const fileId = extractFileId(block.document || block.media);
        if (fileId) {
            const res = {
                type: 'document',
                document: { type: 'document', media: fileId }
            };
            if (cleanCaption) res.caption = cleanCaption;
            return res;
        }
    }

    // 7. معالجة كتلة البصمات الصوتية InputRichBlockVoiceNote -> InputMediaVoiceNote
    if (block.type === 'voice_note' || block.voice_note || block.voice) {
        const fileId = extractFileId(block.voice_note || block.voice || block.media);
        if (fileId) {
            const res = {
                type: 'voice_note',
                voice_note: { type: 'voice_note', media: fileId }
            };
            if (cleanCaption) res.caption = cleanCaption;
            return res;
        }
    }

    return block;
}

function buildRichMediaPayload(richObj) {
    const payload = {
        is_rtl: richObj.is_rtl ?? true
    };

    if (Array.isArray(richObj.blocks)) {
        payload.blocks = richObj.blocks.map(normalizeRichBlock);
    } else if (richObj.html) {
        payload.html = richObj.html;
    } else if (richObj.markdown) {
        payload.markdown = richObj.markdown;
    }

    if (Array.isArray(richObj.media) && richObj.media.length > 0) {
        payload.media = richObj.media.map((item, index) => {
            if (!item || typeof item !== 'object') return item;

            let type = item.media?.type || item.type;
            let fileId = item.media?.media || item.media || item.file_id;

            const src = item.media || item;
            if (Array.isArray(src.photo) && src.photo.length > 0) {
                type = 'photo';
                fileId = src.photo[src.photo.length - 1].file_id;
            } else if (src.photo?.file_id) {
                type = 'photo';
                fileId = src.photo.file_id;
            } else if (src.video?.file_id) {
                type = 'video';
                fileId = src.video.file_id;
            } else if (src.animation?.file_id) {
                type = 'animation';
                fileId = src.animation.file_id;
            } else if (src.document?.file_id) {
                type = 'document';
                fileId = src.document.file_id;
            } else if (src.audio?.file_id) {
                type = 'audio';
                fileId = src.audio.file_id;
            } else if (src.voice?.file_id || src.voice_note?.file_id) {
                type = 'voice_note';
                fileId = (src.voice || src.voice_note).file_id;
            }

            if (type && fileId) {
                return {
                    id: item.id || `media_${index + 1}`,
                    media: { type, media: fileId }
                };
            }
            return item;
        });
    }

    return payload;
}


// 2. دالة إرسال الردود المحفوظة والتلقائية (تدعم العادية والـ Rich معاً)
export async function sendRichMessage(targetChat, matchData, threadId = null, replyToMsgId = null, bizConnectionId = null) {
    let rawContent = matchData.content || '';
    const { cleanText, replyMarkup } = await parseAndBuildKeyboard(rawContent);
    const fType = matchData.fileType || 'text';

    const sendParams = { chat_id: targetChat };
    if (threadId) sendParams.message_thread_id = threadId;
    if (replyToMsgId) sendParams.reply_parameters = { message_id: replyToMsgId, allow_sending_without_reply: true };
    if (bizConnectionId) sendParams.business_connection_id = bizConnectionId;

    // أ. إذا كان الرد المحفوظ عبارة عن رسالة غنية (Rich Message)
    if (fType === 'rich' && matchData.entities && matchData.entities.rich_message) {
        const savedRich = matchData.entities.rich_message;
        const { cleanedRich, replyMarkup: richBtnMarkup } = await processRichMessageButtons(savedRich, rawContent);

        sendParams.rich_message = buildRichMediaPayload(cleanedRich);

        const finalMarkup = richBtnMarkup || replyMarkup || matchData.entities.reply_markup;
        if (finalMarkup) sendParams.reply_markup = finalMarkup;

        try {
            return await api.sendRichMessage(sendParams);
        } catch (e) {
            console.error("Rich Message Error:", e);
            return null;
        }
    }

    // ب. إذا كان الرد المحفوظ رسالة عادية (نص أو وسائط غير Rich)
    if (replyMarkup) sendParams.reply_markup = replyMarkup;

    // للوسائط: إذا كان النص فارغاً بعد إزالة كود الأزرار {{...}} نجعل الكابشن undefined
    const cleanCaption = cleanText === '\u200b' ? '' : cleanText;
    const savedEntities = Array.isArray(matchData.entities) ? matchData.entities : undefined;

    try {
        if (fType === 'photo' && matchData.fileId) {
            const ents = trimEntities(savedEntities, cleanCaption.length);
            return await api.sendPhoto({ ...sendParams, photo: matchData.fileId, caption: cleanCaption || undefined, caption_entities: ents });
        } else if (fType === 'video' && matchData.fileId) {
            const ents = trimEntities(savedEntities, cleanCaption.length);
            return await api.sendVideo({ ...sendParams, video: matchData.fileId, caption: cleanCaption || undefined, caption_entities: ents });
        } else if (fType === 'animation' && matchData.fileId) {
            const ents = trimEntities(savedEntities, cleanCaption.length);
            return await api.sendAnimation({ ...sendParams, animation: matchData.fileId, caption: cleanCaption || undefined, caption_entities: ents });
        } else if (fType === 'document' && matchData.fileId) {
            const ents = trimEntities(savedEntities, cleanCaption.length);
            return await api.sendDocument({ ...sendParams, document: matchData.fileId, caption: cleanCaption || undefined, caption_entities: ents });
        } else if (fType === 'voice' && matchData.fileId) {
            const ents = trimEntities(savedEntities, cleanCaption.length);
            return await api.sendVoice({ ...sendParams, voice: matchData.fileId, caption: cleanCaption || undefined, caption_entities: ents });
        } else if (fType === 'audio' && matchData.fileId) {
            const ents = trimEntities(savedEntities, cleanCaption.length);
            return await api.sendAudio({ ...sendParams, audio: matchData.fileId, caption: cleanCaption || undefined, caption_entities: ents });
        } else if (fType === 'sticker' && matchData.fileId) {
            return await api.sendSticker({ ...sendParams, sticker: matchData.fileId });
        } else {
            // رسالة نصية عادية مع الحفاظ على الايموجيات المميزة والتنسيقات
            const ents = trimEntities(savedEntities, cleanText.length);
            return await api.sendMessage({ ...sendParams, text: cleanText, entities: ents });
        }
    } catch (e) {
        console.error("Normal Reply Error:", e);
        return null;
    }
}

// 3. دالة نقل الرسائل (Mirror)
export async function mirrorMessage(sourceMsg, targetChatId, { threadId = null, replyToMsgId = null, bizConnectionId = null, parseButtons = false } = {}) {
    const sendParams = { chat_id: targetChatId };
    if (threadId) sendParams.message_thread_id = threadId;
    if (replyToMsgId) sendParams.reply_parameters = { message_id: replyToMsgId, allow_sending_without_reply: true };
    if (bizConnectionId) sendParams.business_connection_id = bizConnectionId;

    const rawText = sourceMsg.text || sourceMsg.caption || '';
    let cleanText = rawText;
    let customMarkup = null;

    if (parseButtons && rawText) {
        const parsed = await parseAndBuildKeyboard(rawText);
        cleanText = parsed.cleanText;
        customMarkup = parsed.replyMarkup;
    }

    if (sourceMsg.rich_message) {
        let richToUse = sourceMsg.rich_message;
        let richMarkup = null;

        if (parseButtons) {
            const processed = await processRichMessageButtons(sourceMsg.rich_message, rawText);
            richToUse = processed.cleanedRich;
            richMarkup = processed.replyMarkup;
        }

        sendParams.rich_message = buildRichMediaPayload(richToUse);

        const finalMarkup = richMarkup || customMarkup || sourceMsg.reply_markup;
        if (finalMarkup) sendParams.reply_markup = finalMarkup;

        return await api.sendRichMessage(sendParams);
    }

    const finalMarkup = customMarkup || sourceMsg.reply_markup;
    if (finalMarkup) sendParams.reply_markup = finalMarkup;

    if (sourceMsg.photo) {
        const ents = trimEntities(sourceMsg.caption_entities, cleanText.length);
        return await api.sendPhoto({ ...sendParams, photo: sourceMsg.photo[sourceMsg.photo.length - 1].file_id, caption: cleanText || undefined, caption_entities: ents });
    } else if (sourceMsg.video) {
        const ents = trimEntities(sourceMsg.caption_entities, cleanText.length);
        return await api.sendVideo({ ...sendParams, video: sourceMsg.video.file_id, caption: cleanText || undefined, caption_entities: ents });
    } else if (sourceMsg.animation) {
        const ents = trimEntities(sourceMsg.caption_entities, cleanText.length);
        return await api.sendAnimation({ ...sendParams, animation: sourceMsg.animation.file_id, caption: cleanText || undefined, caption_entities: ents });
    } else if (sourceMsg.document) {
        const ents = trimEntities(sourceMsg.caption_entities, cleanText.length);
        return await api.sendDocument({ ...sendParams, document: sourceMsg.document.file_id, caption: cleanText || undefined, caption_entities: ents });
    } else if (sourceMsg.audio) {
        const ents = trimEntities(sourceMsg.caption_entities, cleanText.length);
        return await api.sendAudio({ ...sendParams, audio: sourceMsg.audio.file_id, caption: cleanText || undefined, caption_entities: ents });
    } else if (sourceMsg.voice) {
        const ents = trimEntities(sourceMsg.caption_entities, cleanText.length);
        return await api.sendVoice({ ...sendParams, voice: sourceMsg.voice.file_id, caption: cleanText || undefined, caption_entities: ents });
    } else if (sourceMsg.sticker) {
        return await api.sendSticker({ ...sendParams, sticker: sourceMsg.sticker.file_id });
    } else if (sourceMsg.video_note) {
        return await api.sendVideoNote({ ...sendParams, video_note: sourceMsg.video_note.file_id });
    } else if (sourceMsg.story) {
        const s = sourceMsg.story;
        const sChat = s.chat || {};
        const sTitle = [sChat.first_name, sChat.last_name, sChat.title].filter(Boolean).join(' ') || 'مستخدم';
        const userLink = sChat.username ? `https://t.me/${sChat.username}` : (sChat.id ? `tg://user?id=${sChat.id}` : '');

        let storyText = `<b>ستوري محوّل من:</b> ${userLink ? `<a href="${userLink}">${escapeHtml(sTitle)}</a>` : escapeHtml(sTitle)}`;

        if (sChat.username) {
            const storyUrl = `https://t.me/${sChat.username}/s/${s.id}`;
            storyText += `\n${storyUrl}`;
        }
        if (cleanText) {
            storyText += `\n\n${escapeHtml(cleanText)}`;
        }

        return await api.sendMessage({
            ...sendParams,
            text: storyText,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: false }
        });
    } else if (sourceMsg.text) {
        const ents = trimEntities(sourceMsg.entities, cleanText.length);
        return await api.sendMessage({ ...sendParams, text: cleanText, entities: ents });
    }

    // نسخ أي نوع آخر من الرسائل (إيموجي تفاعلي، جهة اتصال، موقع...) لضمان حفظه في msg_map
    if (sourceMsg.chat?.id && sourceMsg.message_id) {
        try {
            return await api.copyMessage({
                ...sendParams,
                from_chat_id: sourceMsg.chat.id,
                message_id: sourceMsg.message_id
            });
        } catch (e) {}
    }
    return null;
}

// 4. استخراج معلومات الرسالة المحولة
export function getForwardOriginText(msg) {
    const origin = msg.forward_origin;
    if (origin) {
        if (origin.type === 'user' && origin.sender_user) {
            const u = origin.sender_user;
            const fullName = escapeHtml([u.first_name, u.last_name].filter(Boolean).join(' ') || 'مستخدم');
            const link = u.username ? `https://t.me/${u.username}` : `tg://user?id=${u.id}`;
            return `تم التحويل من: <a href="${link}">${fullName}</a>`;
        }
        if (origin.type === 'hidden_user') {
            return `تم التحويل من: ${escapeHtml(origin.sender_user_name || 'مستخدم مخفي')}`;
        }
        if (origin.type === 'chat' && origin.sender_chat) {
            const c = origin.sender_chat;
            const title = escapeHtml(c.title || 'محادثة');
            if (c.username) return `تم التحويل من: <a href="https://t.me/${c.username}">${title}</a>`;
            return `تم التحويل من: ${title}`;
        }
        if (origin.type === 'channel' && origin.chat) {
            const c = origin.chat;
            const title = escapeHtml(c.title || 'قناة');
            if (c.username) {
                const link = origin.message_id ? `https://t.me/${c.username}/${origin.message_id}` : `https://t.me/${c.username}`;
                return `تم التحويل من: <a href="${link}">${title}</a>`;
            }
            return `تم التحويل من: ${title}`;
        }
    }

    if (msg.forward_from) {
        const u = msg.forward_from;
        const fullName = escapeHtml([u.first_name, u.last_name].filter(Boolean).join(' ') || 'مستخدم');
        const link = u.username ? `https://t.me/${u.username}` : `tg://user?id=${u.id}`;
        return `تم التحويل من: <a href="https://t.me/${u.username}">${fullName}</a>`;
    }
    if (msg.forward_from_chat) {
        const c = msg.forward_from_chat;
        const title = escapeHtml(c.title || 'قناة/محادثة');
        if (c.username) {
            const link = msg.forward_from_message_id ? `https://t.me/${c.username}/${msg.forward_from_message_id}` : `https://t.me/${c.username}`;
            return `تم التحويل من: <a href="https://t.me/${c.username}">${title}</a>`;
        }
        return `تم التحويل من: ${title}`;
    }
    if (msg.forward_sender_name) {
        return `تم التحويل من: ${escapeHtml(msg.forward_sender_name)}`;
    }

    return null;
}

// ==========================================
// 5. محرك نشر الستوري لحساب الأعمال (Stories)
// ==========================================
function normalizeDigits(str = '') {
    return String(str)
        .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
        .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0));
}

export function parseStoryCommand(rawText, rawEntities = null) {
    if (!rawText || typeof rawText !== 'string') return { isStoryCmd: false };

    const nlIndex = rawText.indexOf('\n');
    const firstLineRaw = nlIndex === -1 ? rawText : rawText.slice(0, nlIndex);
    const firstLine = normalizeDigits(firstLineRaw).trim();

    // يدعم: ستوري 24 / ستوري 48 / ستوري + 24 / !ستوري 24 / .ستوري 48 / ستوري 24 تثبيت / /story 24
    const cmdRegex = /^(?:[!./])?(?:ستوري|story)(?:@[a-zA-Z0-9_]+)?(?:\s*\+?\s*([0-9]+)\s*(?:ساعة|ساعه|ساعات|س|h|hr|hrs)?)?(?:\s+(تثبيت|حفظ|pin))?$/i;
    const match = firstLine.match(cmdRegex);
    if (!match) return { isStoryCmd: false };

    const STORY_PERIODS = {
        6: 21600,
        12: 43200,
        24: 86400,
        48: 172800
    };

    const hours = match[1] ? Number(match[1]) : 24;
    const activePeriod = STORY_PERIODS[hours] || null;
    if (!activePeriod) {
        return {
            isStoryCmd: true,
            validPeriod: false,
            requestedHours: hours
        };
    }

    const pinToProfile = Boolean(match[2]);

    let customCaption = null;
    let customEntities = undefined;

    if (nlIndex !== -1) {
        const afterNl = rawText.slice(nlIndex + 1);
        const leadingSpaces = afterNl.length - afterNl.trimStart().length;
        const trimmedCaption = afterNl.trim();
        const captionStartOffset = nlIndex + 1 + leadingSpaces;
        customCaption = trimmedCaption.slice(0, 2048);

        if (customCaption.length > 0 && Array.isArray(rawEntities)) {
            const shifted = [];
            for (const e of rawEntities) {
                const eStart = e.offset;
                const eEnd = e.offset + e.length;
                if (eEnd > captionStartOffset && eStart < captionStartOffset + customCaption.length) {
                    const newOffset = Math.max(0, eStart - captionStartOffset);
                    const newEnd = Math.min(customCaption.length, eEnd - captionStartOffset);
                    if (newEnd > newOffset) {
                        shifted.push({ ...e, offset: newOffset, length: newEnd - newOffset });
                    }
                }
            }
            if (shifted.length > 0) customEntities = shifted;
        }
    }

    return {
        isStoryCmd: true,
        validPeriod: true,
        hours,
        activePeriod,
        pinToProfile,
        customCaption,
        customEntities
    };
}

export function extractStoryMedia(replyTo) {
    if (!replyTo || typeof replyTo !== 'object') return null;

    if (Array.isArray(replyTo.photo) && replyTo.photo.length > 0) {
        const best = replyTo.photo[replyTo.photo.length - 1];
        return {
            kind: 'photo',
            fileId: best.file_id,
            fileSize: best.file_size || 0,
            fileName: 'story.jpg',
            mimeType: 'image/jpeg'
        };
    }

    if (replyTo.video && replyTo.video.file_id) {
        const v = replyTo.video;
        const rawName = v.file_name || 'story.mp4';
        const fileName = /\.[a-z0-9]+$/i.test(rawName) ? rawName : `${rawName}.mp4`;
        return {
            kind: 'video',
            fileId: v.file_id,
            fileSize: v.file_size || 0,
            fileName,
            mimeType: v.mime_type || 'video/mp4',
            duration: v.duration,
            isAnimation: false
        };
    }

    if (replyTo.animation && replyTo.animation.file_id) {
        const a = replyTo.animation;
        const rawName = a.file_name || 'story.mp4';
        const fileName = /\.mp4$/i.test(rawName) ? rawName : 'story.mp4';
        return {
            kind: 'video',
            fileId: a.file_id,
            fileSize: a.file_size || 0,
            fileName,
            mimeType: 'video/mp4',
            duration: a.duration,
            isAnimation: true
        };
    }

    if (replyTo.video_note && replyTo.video_note.file_id) {
        const vn = replyTo.video_note;
        return {
            kind: 'video',
            fileId: vn.file_id,
            fileSize: vn.file_size || 0,
            fileName: 'story.mp4',
            mimeType: 'video/mp4',
            duration: vn.duration,
            isAnimation: false
        };
    }

    if (replyTo.document && replyTo.document.file_id) {
        const d = replyTo.document;
        const mime = (d.mime_type || '').toLowerCase();
        const fName = (d.file_name || '').toLowerCase();

        if (mime.startsWith('image/') || /\.(jpg|jpeg|png|webp)$/.test(fName)) {
            return {
                kind: 'photo',
                fileId: d.file_id,
                fileSize: d.file_size || 0,
                fileName: d.file_name || 'story.jpg',
                mimeType: d.mime_type || 'image/jpeg'
            };
        }

        if (mime.startsWith('video/') || /\.(mp4|mov|m4v)$/.test(fName)) {
            return {
                kind: 'video',
                fileId: d.file_id,
                fileSize: d.file_size || 0,
                fileName: d.file_name || 'story.mp4',
                mimeType: d.mime_type || 'video/mp4',
                duration: undefined,
                isAnimation: false
            };
        }
    }

    // دعم احتياطي في حال كانت الوسائط داخل Rich Message
    if (replyTo.rich_message && Array.isArray(replyTo.rich_message.blocks)) {
        for (const block of replyTo.rich_message.blocks) {
            if (block.type === 'photo' || block.photo) {
                const fid = extractFileId(block.photo || block.media);
                if (fid) return { kind: 'photo', fileId: fid, fileSize: 0, fileName: 'story.jpg', mimeType: 'image/jpeg' };
            }
            if (block.type === 'video' || block.video) {
                const fid = extractFileId(block.video || block.media);
                if (fid) return { kind: 'video', fileId: fid, fileSize: 0, fileName: 'story.mp4', mimeType: 'video/mp4', isAnimation: false };
            }
        }
    }

    return null;
}

export async function publishBusinessStory({ bizConnectionId, replyTo, storyCmd }) {
    if (!bizConnectionId) {
        const err = new Error('NO_BIZ_CONNECTION');
        err.userMessage = '⚠️ لم يتم العثور على اتصال أعمال نشط. تأكد من ربط البوت بحساب تيليجرام للأعمال أولاً.';
        throw err;
    }

    const media = extractStoryMedia(replyTo);
    if (!media) {
        const err = new Error('NO_STORY_MEDIA');
        err.userMessage = '⚠️ الرسالة المردود عليها لا تحتوي على صورة أو فيديو لنشره كستوري.';
        throw err;
    }

    if (media.kind === 'photo' && media.fileSize > 10 * 1024 * 1024) {
        const err = new Error('PHOTO_TOO_BIG');
        err.userMessage = '⚠️ حجم الصورة يتجاوز الحد الأقصى المسموح به للستوري (10 ميجابايت).';
        throw err;
    }

    if (media.fileSize > 20 * 1024 * 1024) {
        const err = new Error('FILE_TOO_BIG');
        err.userMessage = '⚠️ حجم الفيديو يتجاوز الحد الأقصى المسموح لتحميل البوتات في تيليجرام (20 ميجابايت).';
        throw err;
    }

    const bytes = await api.getFileContent(media.fileId);

    let content;
    if (media.kind === 'photo') {
        content = {
            type: 'photo',
            photo: new InputFile(bytes, media.fileName, { type: media.mimeType })
        };
    } else {
        content = {
            type: 'video',
            video: new InputFile(bytes, media.fileName, { type: media.mimeType })
        };
        if (typeof media.duration === 'number' && media.duration > 0 && media.duration <= 60) {
            content.duration = media.duration;
        }
        if (media.isAnimation) {
            content.is_animation = true;
        }
    }

    let finalCaption = undefined;
    let finalEntities = undefined;

    if (storyCmd.customCaption !== null) {
        if (storyCmd.customCaption.length > 0) {
            finalCaption = storyCmd.customCaption;
            finalEntities = storyCmd.customEntities;
        }
    } else if (replyTo.caption) {
        finalCaption = replyTo.caption.slice(0, 2048);
        finalEntities = trimEntities(replyTo.caption_entities, finalCaption.length);
    }

    const storyParams = {
        business_connection_id: bizConnectionId,
        content,
        active_period: storyCmd.activePeriod,
        post_to_chat_page: Boolean(storyCmd.pinToProfile)
    };

    if (finalCaption) {
        storyParams.caption = finalCaption;
        if (Array.isArray(finalEntities) && finalEntities.length > 0) {
            storyParams.caption_entities = finalEntities;
        }
    }

    const postedStory = await api.postStory(storyParams);
    return { postedStory, mediaKind: media.kind };
}

export function buildStorySuccessMessage(postedStory, mediaKind, storyCmd) {
    const mediaLabel = mediaKind === 'video' ? 'فيديو 🎬' : 'صورة 🖼';
    const pinLabel = storyCmd.pinToProfile ? '\n• التثبيت في الملف الشخصي: مفعل 📌' : '';
    const text = `✅ <b>تم نشر الستوري بنجاح!</b>\n\n` +
                 `• النوع: ${mediaLabel}\n` +
                 `• المدة: ${storyCmd.hours} ساعة` +
                 pinLabel;

    const inline_keyboard = [];
    const sChat = postedStory?.chat;
    const sId = postedStory?.id;

    if (sChat?.username && sId) {
        inline_keyboard.push([{
            text: 'رؤية الستوري',
            url: `https://t.me/${sChat.username}/s/${sId}`,
            icon_custom_emoji_id: '5886455371559604605'
        }]);
    }
    if (sId) {
        inline_keyboard.push([{
            text: 'حذف الستوري',
            callback_data: `delstory_${sId}`,
            style: 'danger',
            icon_custom_emoji_id: '6021413766669801212'
        }]);
    }

    return {
        text,
        replyMarkup: inline_keyboard.length > 0 ? { inline_keyboard } : undefined
    };
}

export function formatStoryError(err) {
    if (err?.userMessage) return err.userMessage;

    const desc = String(err?.description || err?.message || err || 'خطأ غير معروف');
    const upper = desc.toUpperCase();

    if (upper.includes('RIGHT') || upper.includes('MANAGE_STORIES') || desc.toLowerCase().includes('not enough rights')) {
        return `⚠️ البوت لا يمتلك صلاحية إدارة القصص!\nيرجى الدخول إلى: <b>إعدادات تيليجرام &gt; تيليجرام للأعمال &gt; البوتات (Chatbots)</b> وتفعيل صلاحية <b>إدارة القصص (Manage Stories)</b>.`;
    }
    if (upper.includes('STORIES_TOO_MUCH') || upper.includes('STORY_SEND_FLOOD')) {
        return `⚠️ تم الوصول إلى الحد الأقصى المسموح به لنشر القصص في حسابك حالياً.`;
    }
    if (upper.includes('FILE IS TOO BIG')) {
        return `⚠️ حجم الملف كبير جداً ولا يمكن للبوت تحميله (الحد الأقصى 20 ميجابايت للفيديو و10 ميجابايت للصور).`;
    }
    if (upper.includes('PHOTO_INVALID_DIMENSIONS') || upper.includes('VIDEO_FILE_INVALID')) {
        return `⚠️ رفض تيليجرام أبعاد أو صيغة الملف للستوري (يفضل للصور أبعاد 1080×1920 وللفيديو MP4 بأبعاد 720×1280).\n<code>${escapeHtml(desc)}</code>`;
    }

    return `⚠️ تعذر نشر الستوري:\n<code>${escapeHtml(desc)}</code>`;
}
