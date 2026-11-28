"""Online Urgan — Telegram bot.

Vazifalari:
  1. `approve_<id>` / `reject_<id>` — o'qituvchi arizasini tasdiqlash/rad etish.
     "✅ Tasdiqlash" bosilganda `TeacherApplication.is_approved = True` bo'lib,
     `save()` orqali bazaga yoziladi, xabar "✅ Tasdiqlandi" ga o'zgaradi.
     Xabar yuborishdagi xatolar tasdiqni bekor qilmaydi (DB allaqachon saqlangan).
  2. `/start <token>` — foydalanuvchini Django hisobi bilan bog'lash (ixtiyoriy;
     keyingi bildirishnomalar uchun). Tasdiqlash kodi esa endi foydalanuvchiga
     emas, faqat adminga boradi: `accounts.telegram_service.send_code_to_admin()`.
  3. `/id` — chat ID (admin guruh/kanal ID sini olish uchun).

Muhim: Django muhiti (`django.setup()`) ORM import'laridan OLDIN sozlanadi.
"""

import asyncio
import os
import sys
from pathlib import Path

import django
from asgiref.sync import sync_to_async

# --- 1. Django muhiti ------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'core.settings')
django.setup()

from aiogram import Bot, Dispatcher, F  # noqa: E402
from aiogram.exceptions import TelegramBadRequest  # noqa: E402
from aiogram.filters import Command, CommandStart, CommandObject  # noqa: E402
from aiogram.types import CallbackQuery, Message  # noqa: E402
from django.conf import settings  # noqa: E402
from django.contrib.auth import get_user_model  # noqa: E402
from django.db import transaction  # noqa: E402
from django.utils import timezone  # noqa: E402

from accounts import telegram_service  # noqa: E402
from accounts.models import TelegramUserLink  # noqa: E402
from online_urgat.models import TeacherApplication  # noqa: E402

User = get_user_model()

TOKEN = getattr(settings, 'TELEGRAM_BOT_TOKEN', '') or os.getenv('TELEGRAM_BOT_TOKEN', '')
ADMIN_IDS = telegram_service.admin_chat_ids()

bot = Bot(token=TOKEN)
dp = Dispatcher()

APPROVED_SUFFIX = '\n\n✅ Tasdiqlandi'
REJECTED_SUFFIX = '\n\n❌ Rad etildi'


def is_admin(telegram_user_id):
    """Adminlikni tekshirish. `ADMIN_TELEGRAM_ID` vergul bilan bir nechta bo'lishi mumkin."""
    return bool(ADMIN_IDS) and int(telegram_user_id or 0) in ADMIN_IDS


# ==========================================================================
# Baza amallari
# ==========================================================================
def _set_profile_verified(user, verified=True):
    """Profilni faollashtiradi (`UserProfile.is_verified`)."""
    profile = getattr(user, 'userprofile', None) or getattr(user, 'profile', None)
    if profile is not None and hasattr(profile, 'is_verified'):
        if bool(profile.is_verified) != bool(verified):
            profile.is_verified = verified
            profile.save(update_fields=['is_verified'])
        return profile
    return None


def approve_application_sync(app_id):
    """Arizani tasdiqlaydi va bazaga saqlaydi. Qaytaradi: (application, is_newly_approved).

    Nega `TeacherApplication.approve()` ishlatiladi: rol mantiqi (is_approved +
    is_staff + UserProfile.is_verified) bitta joyda — modelda. Bu yerda qo'shimcha
    `select_for_update()` bilan yozuv qulflanadi va `save(update_fields=...)`
    aniq bajariladi; transaction commit bo'lgach qiymat bazada qoladi.
    """
    with transaction.atomic():
        teacher_app = (
            TeacherApplication.objects
            .select_for_update()
            .get(id=app_id)
        )
        was_approved = bool(teacher_app.is_approved)

        teacher_app.is_approved = True
        teacher_app.save(update_fields=['is_approved'])

        user = User.objects.select_for_update().get(pk=teacher_app.user_id)
        if not user.is_staff:
            user.is_staff = True
            user.save(update_fields=['is_staff'])
        _set_profile_verified(user, True)
        teacher_app.user = user

    return teacher_app, (not was_approved)


def reject_application_sync(app_id):
    """Arizani rad etadi — yozuv o'chirilmaydi, faqat holat o'zgaradi."""
    with transaction.atomic():
        teacher_app = TeacherApplication.objects.select_related('user').get(id=app_id)
        teacher_app.is_approved = False
        teacher_app.save(update_fields=['is_approved'])
        _set_profile_verified(teacher_app.user, False)
    return teacher_app


def application_state_sync(app_id):
    """Bazadagi haqiqiy holatni qaytaradi (handler javobi uchun tekshiruv)."""
    return (
        TeacherApplication.objects
        .select_related('user')
        .only('id', 'is_approved', 'user__username', 'user__first_name', 'user__last_name')
        .get(id=app_id)
    )


def link_chat_sync(token, chat_id, telegram_username=''):
    """`/start <token>` — chat_id ni hisobga bog'laydi.

    Qaytaradi: (user, link) yoki (None, None) agar token yaroqsiz bo'lsa.
    """
    link = None
    if token:
        link = TelegramUserLink.objects.select_related('user').filter(link_token=token).first()

    # Token yo'q/eskirgan: username bo'yicha bog'lanmagan yozuvni topamiz
    if link is None:
        username = telegram_service.normalize_telegram_username(telegram_username)
        if username:
            link = (
                TelegramUserLink.objects.select_related('user')
                .filter(username__iexact=username, chat_id__isnull=True)
                .first()
            )

    if link is None:
        return None, None

    # Boshqa yozuv shu chatga bog'langan bo'lsa — uning chat_id'sini bo'shatamiz
    TelegramUserLink.objects.filter(chat_id=chat_id).exclude(pk=link.pk).update(
        chat_id=None, updated_at=timezone.now()
    )

    username = telegram_service.normalize_telegram_username(telegram_username)
    updated = ['chat_id', 'updated_at']
    link.chat_id = chat_id
    if username and link.username != username:
        link.username = username
        updated.append('username')
    link.link_token = ''
    updated.append('link_token')
    link.is_verified = True
    updated.append('is_verified')
    link.save(update_fields=updated)

    return link.user, link


def user_for_chat_sync(chat_id):
    link = TelegramUserLink.objects.select_related('user').filter(chat_id=chat_id).first()
    return link.user if link else None


def new_code(user):
    """Yangi 6 xonali kod yaratib, `UserProfile.verification_code` ga yozadi."""
    import secrets

    code = f'{secrets.randbelow(1000000):06d}'
    profile = getattr(user, 'userprofile', None) or getattr(user, 'profile', None)
    if profile is not None and hasattr(profile, 'verification_code'):
        profile.verification_code = code
        profile.save(update_fields=['verification_code'])
    return code


# ==========================================================================
# Yordamchilar
# ==========================================================================
def _strip_old_status(text):
    base = (text or '').rstrip()
    for suffix in (APPROVED_SUFFIX.strip(), REJECTED_SUFFIX.strip()):
        if base.endswith(suffix):
            base = base[: -len(suffix)].rstrip()
    return base


async def _edit_status(callback: CallbackQuery, suffix):
    """Xabar matnini yangi holat bilan almashtiradi (tugmalar olib tashlanadi).

    Xabar tahrirlanmasa ham tasdiq bazada saqlangan bo'lib qolaveradi.
    """
    base = _strip_old_status(callback.message.caption or callback.message.text or '')
    new_text = base + suffix
    try:
        if callback.message.caption is not None:
            await callback.message.edit_caption(caption=new_text, reply_markup=None)
        else:
            await callback.message.edit_text(text=new_text, reply_markup=None)
    except TelegramBadRequest as exc:
        print(f'Xabarni tahrirlashda xatolik (baza holati o\'zgarmadi): {exc}')


def _parse_app_id(data):
    raw = (data or '').split('_', 1)[-1]
    return int(raw) if raw.isdigit() else None


# ==========================================================================
# Handler'lar — bog'lash
# ==========================================================================
@dp.message(CommandStart(deep_link=True))
async def start_with_token(message: Message, command: CommandObject):
    """`/start <token>` — hisobni chatga bog'laydi (kod yuborilmaydi)."""
    token = (command.args or '').strip()
    user, link = await sync_to_async(link_chat_sync)(
        token, message.chat.id, message.from_user.username or ''
    )

    if user is None:
        await message.answer(
            "❌ Havola eskirgan yoki noto'g'ri.\n\n"
            "Saytga qaytib, ro'yxatdan o'tishni qaytadan boshlang."
        )
        return

    await message.answer(
        "✅ <b>Telegram hisobingiz bog'landi!</b>\n\n"
        "Tasdiqlash kodi administratorga yuboriladi. "
        "Kodni administrator bilan bog'lanib oling.",
        parse_mode='HTML',
    )


@dp.message(CommandStart())
async def start_plain(message: Message):
    """`/start` — tokensiz: holat va chat_id."""
    user = await sync_to_async(user_for_chat_sync)(message.chat.id)
    if user is not None:
        await message.answer(
            f"👋 Salom, <b>{user.get_full_name() or user.username}</b>!\n\n"
            "Telegram hisobingiz sayt bilan bog'langan.",
            parse_mode='HTML',
        )
        return

    await message.answer(
        "👋 Salom! Bu Online Urgan platformasining rasmiy boti.\n\n"
        "O'qituvchi arizalari administratorga shu bot orqali keladi va "
        "tasdiqlash kodi ham administratorga yuboriladi.\n\n"
        f"Sizning chat ID: <code>{message.chat.id}</code>",
        parse_mode='HTML',
    )


@dp.message(Command('id'))
async def show_chat_id(message: Message):
    await message.answer(f"Chat ID: <code>{message.chat.id}</code>", parse_mode='HTML')


@dp.message(Command('code'))
async def resend_code(message: Message):
    """`/code` — kodni FAQAT adminga yuboradi (foydalanuvchiga emas)."""
    if not is_admin(message.from_user.id):
        await message.answer(
            "Tasdiqlash kodi faqat administratorga yuboriladi.\n"
            "Kodni administrator bilan bog'lanib oling."
        )
        return

    user = await sync_to_async(user_for_chat_sync)(message.chat.id)
    if user is None:
        await message.answer(
            "Bu chat hech qanday hisobga bog'lanmagan.\n"
            "Foydalanuvchi saytdagi havola orqali qayta bog'lanadi."
        )
        return

    code = await sync_to_async(new_code)(user)
    await message.answer(
        f"🔐 Yangi tasdiqlash kodi: <code>{code}</code>",
        parse_mode='HTML',
    )


# ==========================================================================
# Handler'lar — o'qituvchi arizasi
# ==========================================================================
@dp.callback_query(F.data.startswith('approve_'))
async def approve_teacher(callback: CallbackQuery):
    if not is_admin(callback.from_user.id):
        await callback.answer('Sizda bu amalni bajarish huquqi yo\'q!', show_alert=True)
        return

    app_id = _parse_app_id(callback.data)
    if app_id is None:
        await callback.answer("Ariza ID noto'g'ri.", show_alert=True)
        return

    try:
        teacher_app, newly = await sync_to_async(approve_application_sync)(app_id)
    except TeacherApplication.DoesNotExist:
        await callback.answer("Bunday ariza topilmadi yoki allaqachon o'chirilgan!", show_alert=True)
        return
    except Exception as exc:  # noqa: BLE001
        print(f"Tasdiqlashda xatolik (app_id={app_id}): {exc}")
        await callback.answer(
            "Tasdiqlashda xatolik yuz berdi. Baza saqlanmadi, qayta urinib ko'ring.",
            show_alert=True,
        )
        return

    # Bazadagi haqiqiy holatni qayta o'qib tekshiramiz
    saved = await sync_to_async(application_state_sync)(app_id)
    if not saved.is_approved:
        print(f"OGOHLANTIRISH: app_id={app_id} is_approved bazaga yozilmadi!")
        await callback.answer(
            "Tasdiqlash bazaga saqlanmadi. Iltimos, Django admin panelidan tekshiring.",
            show_alert=True,
        )
        return

    await _edit_status(callback, APPROVED_SUFFIX)

    # O'qituvchining o'ziga xabar (Telegram bog'langan bo'lsa) — xato bo'lsa ham davom etamiz
    try:
        link = await sync_to_async(
            lambda: TelegramUserLink.objects.filter(
                user=teacher_app.user, chat_id__isnull=False).first()
        )()
        if link is not None and link.chat_id:
            await telegram_service.asend_message(
                link.chat_id,
                "🎉 <b>Tabriklaymiz!</b>\n\n"
                "O'qituvchi arizangiz tasdiqlandi. Endi kabinetingizga kirib "
                "kurs, test va jonli dars yaratishingiz mumkin.",
                parse_mode='HTML',
            )
    except Exception as exc:  # noqa: BLE001 — xabar yetmasa ham tasdiq saqlanadi
        print(f"O'qituvchiga xabar yuborishda xatolik: {exc}")

    name = teacher_app.user.get_full_name() or teacher_app.user.username
    await callback.message.answer(
        f'✅ {name} tasdiqlandi — ariza bazaga saqlandi (is_approved = True).'
        if newly else
        f'{name} allaqachon tasdiqlangan edi — holat yangilandi.'
    )


@dp.callback_query(F.data.startswith('reject_'))
async def reject_teacher(callback: CallbackQuery):
    if not is_admin(callback.from_user.id):
        await callback.answer('Sizda bu amalni bajarish huquqi yo\'q!', show_alert=True)
        return

    app_id = _parse_app_id(callback.data)
    if app_id is None:
        await callback.answer("Ariza ID noto'g'ri.", show_alert=True)
        return

    try:
        teacher_app = await sync_to_async(reject_application_sync)(app_id)
    except TeacherApplication.DoesNotExist:
        await callback.answer("Bunday ariza topilmadi yoki allaqachon o'chirilgan!", show_alert=True)
        return
    except Exception as exc:  # noqa: BLE001
        print(f"Rad etishda xatolik (app_id={app_id}): {exc}")
        await callback.answer("Rad etishda xatolik yuz berdi. Qayta urinib ko'ring.", show_alert=True)
        return

    await _edit_status(callback, REJECTED_SUFFIX)

    try:
        link = await sync_to_async(
            lambda: TelegramUserLink.objects.filter(
                user=teacher_app.user, chat_id__isnull=False).first()
        )()
        if link is not None and link.chat_id:
            await telegram_service.asend_message(
                link.chat_id,
                "ℹ️ O'qituvchi arizangiz ko'rib chiqildi va hozircha rad etildi.\n"
                "Qo'shimcha ma'lumot uchun administrator bilan bog'laning.",
            )
    except Exception as exc:  # noqa: BLE001
        print(f"Xabar yuborishda xatolik: {exc}")

    await callback.message.answer(f"❌ {teacher_app.user.username} arizasi rad etildi.")


@dp.message(F.text)
async def check_admin(message: Message):
    if not is_admin(message.from_user.id):
        return
    await message.answer(
        "Assalomu alaykum! Bu Online Urgan platformasining admin boti.\n\n"
        "• Yangi o'qituvchi arizalari shu yerga ✅ Tasdiqlash / ❌ Rad etish "
        "tugmalari bilan keladi.\n"
        "• Ro'yxatdan o'tish tasdiqlash kodi ham faqat shu chatga yuboriladi.\n"
        f"• Sizning chat ID: {message.chat.id}"
    )


async def main():
    if not TOKEN:
        raise SystemExit('TELEGRAM_BOT_TOKEN sozlanmagan.')
    if not ADMIN_IDS:
        raise SystemExit('ADMIN_TELEGRAM_ID sozlanmagan — tasdiqlash ishlamaydi.')
    me = await bot.get_me()
    print(f'Bot ishga tushdi: @{me.username} (admin id: {ADMIN_IDS})')
    await dp.start_polling(bot)


if __name__ == '__main__':
    asyncio.run(main())
