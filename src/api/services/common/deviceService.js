const Device = require('../../models/common/Device');
const { AppError, ErrorCodes } = require('../../../utils/AppError');
const { preferences } = require('./devicePreferences');

function identifier(value) {
  if (typeof value !== 'string' || !value.length || value.length > 256 || value.trim() !== value) {
    throw new AppError('Identifiant appareil invalide', 400, ErrorCodes.VALIDATION_ERROR);
  }
}

function providerIdentifier(value, max) {
  if (value === undefined || value === null || value === '') return;
  if (typeof value !== 'string' || value.length > max || value.trim() !== value) {
    throw new AppError('Identifiant de notification invalide', 400, ErrorCodes.VALIDATION_ERROR);
  }
}

function ownerRequired(device, userId, allowUnowned = false) {
  if (!userId || (device.user && String(device.user) !== String(userId)) || (!device.user && !allowUnowned)) {
    throw new AppError('Cet appareil appartient a un autre compte', 403, ErrorCodes.OWNERSHIP_REQUIRED);
  }
}

/**
 * Etat de joignabilite d'un device, derive de ce qu'il porte.
 *
 * `both` n'est pas une hesitation : c'est l'etat normal pendant la
 * cohabitation. providerRouter tranche ensuite par device, selon le palier.
 */
function resoudreProvider(device) {
  const aFcm = Boolean(device.fcmToken);
  const aOs = Boolean(device.playerId);
  if (aFcm && aOs) return 'both';
  if (aFcm) return 'fcm';
  if (aOs) return 'onesignal';
  return 'unreachable';
}

class DeviceService {
  
  /**
   * Marque une notification comme reellement recue par l'appareil.
   * FCM ne le dit jamais : il confirme l'acceptation, pas l'affichage.
   */
  async ackDelivery(data = {}) {
    const { msgId, deviceId } = data || {};
    const identifier = (value, max) => typeof value === 'string' &&
      value.length > 0 && value.length <= max && value.trim() === value;
    if (!identifier(msgId, 128) || !identifier(deviceId, 256)) return null;
    const PushDelivery = require('../../models/common/PushDelivery');
    const appId = require('../push/appContext').appId();
    return PushDelivery.findOneAndUpdate(
      { msgId, deviceId, appId },
      { $set: { status: 'acked', ackAt: new Date() } },
      { new: true }
    );
  }

  async registerDevice(deviceData) {
    const savedPreferences = preferences(deviceData); // Validate before any write.
    const { deviceId, playerId, platform, deviceInfo, user = null,
            fcmToken = null, manufacturer = null } = deviceData;
    identifier(deviceId);
    providerIdentifier(playerId, 256);
    providerIdentifier(fcmToken, 4096);
    if (!['android', 'ios'].includes(platform)) throw new AppError('Plateforme appareil invalide', 400, ErrorCodes.VALIDATION_ERROR);

    let device = await Device.findOne({ deviceId });

    if (device && user) ownerRequired(device, user, true);
    const canRotate = !device?.user || Boolean(user && String(device.user) === String(user));
    // Token possession alone cannot move a different account's registered
    // endpoint. Validate aliases before claiming an unowned row or writing.
    if (canRotate) {
      for (const [key, value] of [['fcmToken', fcmToken], ['playerId', playerId]]) {
        if (!value || value === device?.[key]) continue;
        const alias = await Device.findOne({ [key]: value, deviceId: { $ne: deviceId } });
        if (alias?.user && (!user || String(alias.user) !== String(user))) {
          throw new AppError('Cet appareil appartient a un autre compte', 403, ErrorCodes.OWNERSHIP_REQUIRED);
        }
      }
    }

    if (device) {
      if (user && !device.user) {
        // Claim an unowned device atomically: two authenticated accounts cannot
        // both replace an owner after observing the same anonymous row.
        device = await Device.findOneAndUpdate({ deviceId, user: null },
          { $set: { user, userType: 'registered' } }, { new: true, runValidators: true });
        if (!device) throw new AppError('Le compte de cet appareil a change', 403, ErrorCodes.OWNERSHIP_REQUIRED);
      }
      // A guest refresh can keep preferences up to date, but an arbitrary
      // deviceId must not redirect an account's private pushes to a new token.
      const canRotateEndpoint = !device.user || Boolean(user && String(device.user) === String(user));
      // Ne jamais ECRASER un playerId existant par null : une app qui migre
      // vers FCM cesse d'envoyer playerId, et on perdrait le filet OneSignal
      // avant meme d'avoir confirme que FCM fonctionne pour ce device.
      if (canRotateEndpoint && playerId) device.playerId = playerId;
      device.platform = platform;
      device.deviceInfo = deviceInfo || device.deviceInfo;
      device.isActive = true;
      device.lastActiveAt = new Date();
      Object.assign(device, savedPreferences);
      if (manufacturer) device.manufacturer = manufacturer;

      if (canRotateEndpoint && fcmToken && fcmToken !== device.fcmToken) {
        // Le meme token ne doit jamais vivre sur deux devices, sinon double
        // notification. Un reinstall genere un nouveau deviceId mais peut
        // reprendre le token : on le detache de son ancien porteur.
        await Device.updateMany(
          { fcmToken, deviceId: { $ne: deviceId },
            ...(user ? { $or: [{ user: null }, { user }] } : { user: null }) },
          { $unset: { fcmToken: '', fcmTokenSource: '' } }
        );
        device.fcmToken = fcmToken;
        device.fcmTokenSource = 'sdk';
        device.fcmTokenUpdatedAt = new Date();
      }
      if (fcmToken && (canRotateEndpoint || fcmToken === device.fcmToken)) {
        // A successful SDK registration is also a heartbeat when the token did
        // not rotate; omitting it preserves the previous token and timestamp.
        device.fcmTokenSource = 'sdk';
        device.fcmTokenUpdatedAt = new Date();
      }

      device.pushProvider = resoudreProvider(device);

      // Mongoose adds this owner predicate to the save update. A concurrent
      // logout/account switch must not receive a stale account's endpoint.
      device.$where = { user: device.user || null };
      try { return await device.save(); }
      catch (error) {
        if (error.name === 'DocumentNotFoundError') throw new AppError('Le compte de cet appareil a change', 409, ErrorCodes.OWNERSHIP_REQUIRED);
        throw error;
      }
    }

    device = new Device({
      deviceId,
      ...(playerId ? { playerId } : {}),
      platform,
      deviceInfo,
      ...savedPreferences,
      manufacturer,
      user,
      userType: user ? 'registered' : 'guest',
      ...(fcmToken ? {
        fcmToken,
        fcmTokenSource: 'sdk',
        fcmTokenUpdatedAt: new Date(),
      } : {}),
    });
    device.pushProvider = resoudreProvider(device);

    return await device.save();
  }
  
  async linkDeviceToUser(deviceId, userId) {
    identifier(deviceId);
    const device = await Device.findOne({ deviceId, isActive: true });
    
    if (!device) {
      throw new AppError('Device non trouvé', 404, ErrorCodes.NOT_FOUND);
    }
    
    ownerRequired(device, userId, true);
    const linked = await Device.findOneAndUpdate({ deviceId, isActive: true, user: device.user || null },
      { $set: { user: userId, userType: 'registered' } }, { new: true, runValidators: true });
    if (!linked) throw new AppError('Le compte de cet appareil a change', 403, ErrorCodes.OWNERSHIP_REQUIRED);
    return linked;
  }
  
  async unlinkDeviceFromUser(deviceId, userId) {
    identifier(deviceId);
    const device = await Device.findOne({ deviceId, isActive: true });
    
    if (device) {
      ownerRequired(device, userId, true);
      return await Device.findOneAndUpdate({ deviceId, isActive: true, user: device.user || null },
        { $set: { user: null, userType: 'guest' } }, { new: true, runValidators: true });
    }
    
    return null;
  }
  
  async getDevicesByUserType(userType) {
    return await Device.getByUserType(userType);
  }
  
  async deactivateDevice(deviceId, userId) {
    identifier(deviceId);
    const device = await Device.findOne({ deviceId, isActive: true });
    if (!device) return null;
    ownerRequired(device, userId);
    return await Device.findOneAndUpdate(
      { deviceId, user: userId, isActive: true },
      { isActive: false, lastActiveAt: new Date() },
      { new: true }
    );
  }
  
  async updateDevice(deviceId, updateData, userId) {
    const savedPreferences = preferences(updateData);
    identifier(deviceId);
    const device = await Device.findOne({ deviceId, isActive: true });
    if (!device) return null;
    ownerRequired(device, userId);
    // Metadata updates are not an account-linking or token-transfer endpoint.
    const updates = { ...savedPreferences };
    for (const key of ['manufacturer', 'deviceInfo']) if (updateData[key] !== undefined) updates[key] = updateData[key];
    return await Device.findOneAndUpdate(
      { deviceId, user: userId, isActive: true },
      { $set: { ...updates, lastActiveAt: new Date() } },
      { new: true, runValidators: true }
    );
  }
}

module.exports = new DeviceService();
