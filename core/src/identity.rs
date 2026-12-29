//! Снимок подтверждённого состава проекта. Проверка подлинности устройств остаётся у транспорта.
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct ProjectId(pub [u8; 16]);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct DeviceId(pub [u8; 32]);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct OperationId(pub [u8; 16]);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum PersonId {
    Native([u8; 16]),
    /// В v1 нет ID человека. Привязка действует только в рамках прежней комнаты.
    V1(DeviceId),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    Owner,
    Editor,
    Viewer,
}

#[derive(Debug, Eq, PartialEq)]
pub enum IdentityError {
    InvalidMembership,
    InvalidV1Status,
    UnknownDevice,
    ReadOnly,
}

pub struct Participant {
    pub id: PersonId,
    pub role: Role,
    pub devices: Vec<DeviceId>,
}

pub struct Project {
    id: ProjectId,
    version: u64,
    participants: Vec<Participant>,
}

impl Project {
    pub fn new(
        id: ProjectId,
        version: u64,
        participants: Vec<Participant>,
    ) -> Result<Self, IdentityError> {
        let mut people = HashSet::new();
        let mut devices = HashSet::new();
        let owners = participants
            .iter()
            .filter(|p| p.role == Role::Owner)
            .count();
        if version == 0
            || owners != 1
            || participants.iter().any(|p| {
                !people.insert(p.id)
                    || p.devices.is_empty()
                    || p.devices.iter().any(|d| !devices.insert(*d))
            })
        {
            return Err(IdentityError::InvalidMembership);
        }
        Ok(Self {
            id,
            version,
            participants,
        })
    }

    /// project из запроса и подтверждённые поля /v1/status. Заявка pending прав не даёт.
    pub fn from_v1(
        project: &str,
        epoch: u64,
        owner: &str,
        member: &str,
        member_role: &str,
    ) -> Result<Self, IdentityError> {
        let participant = |key: &str, role| {
            let device = DeviceId(v1_id(key)?);
            Ok::<_, IdentityError>(Participant {
                id: PersonId::V1(device),
                role,
                devices: vec![device],
            })
        };
        let mut participants = vec![participant(owner, Role::Owner)?];
        match (member, member_role) {
            ("", "") => {}
            (_, "editor") => participants.push(participant(member, Role::Editor)?),
            (_, "viewer") => participants.push(participant(member, Role::Viewer)?),
            _ => return Err(IdentityError::InvalidV1Status),
        }
        Self::new(ProjectId(v1_id(project)?), epoch, participants)
    }

    pub fn id(&self) -> ProjectId {
        self.id
    }

    pub fn membership_version(&self) -> u64 {
        self.version
    }

    pub fn participants(&self) -> &[Participant] {
        &self.participants
    }

    fn editor(&self, device: DeviceId) -> Result<PersonId, IdentityError> {
        match self
            .participants
            .iter()
            .find(|p| p.devices.contains(&device))
        {
            None => Err(IdentityError::UnknownDevice),
            Some(p) if p.role == Role::Viewer => Err(IdentityError::ReadOnly),
            Some(p) => Ok(p.id),
        }
    }

    /// Голоса по одной ревизии в одном составе проекта.
    pub fn voters(&self, devices: &[DeviceId]) -> Result<HashSet<PersonId>, IdentityError> {
        devices.iter().map(|&device| self.editor(device)).collect()
    }

    pub fn local_edit(
        &self,
        id: OperationId,
        device: DeviceId,
        source_seq: u64,
        revision: u64,
    ) -> Result<Operation, IdentityError> {
        let author = self.editor(device)?;
        let recipients = self
            .participants
            .iter()
            .filter(|p| p.id != author)
            .flat_map(|p| p.devices.iter().map(move |&d| (d, p.id)))
            .collect();
        Ok(Operation {
            id,
            project: self.id,
            membership_version: self.version,
            author,
            device,
            source_seq,
            revision,
            delivery: Delivery {
                recipients,
                applied: HashSet::new(),
                stored_on_server: false,
            },
        })
    }
}

fn v1_id<const N: usize>(value: &str) -> Result<[u8; N], IdentityError> {
    if value.len() != 2 * N
        || !value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(IdentityError::InvalidV1Status);
    }
    let mut bytes = [0; N];
    for (i, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[2 * i..2 * i + 2], 16)
            .map_err(|_| IdentityError::InvalidV1Status)?;
    }
    Ok(bytes)
}

pub struct Operation {
    pub id: OperationId,
    pub project: ProjectId,
    pub membership_version: u64,
    pub author: PersonId,
    pub device: DeviceId,
    pub source_seq: u64,
    pub revision: u64,
    pub delivery: Delivery,
}

pub struct Delivery {
    pub stored_on_server: bool,
    recipients: HashMap<DeviceId, PersonId>,
    applied: HashSet<DeviceId>,
}

impl Delivery {
    /// Только подтверждение применения на устройстве, без транспортных квитанций.
    pub fn acknowledge(&mut self, device: DeviceId) -> Result<(), IdentityError> {
        if !self.recipients.contains_key(&device) {
            return Err(IdentityError::UnknownDevice);
        }
        self.applied.insert(device);
        Ok(())
    }

    pub fn applied_devices(&self) -> &HashSet<DeviceId> {
        &self.applied
    }

    pub fn recipients(&self) -> HashSet<PersonId> {
        self.recipients.values().copied().collect()
    }

    pub fn received(&self) -> HashSet<PersonId> {
        self.applied.iter().map(|d| self.recipients[d]).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROJECT: ProjectId = ProjectId([1; 16]);
    const EDIT: OperationId = OperationId([2; 16]);

    fn participant(n: u8, role: Role) -> Participant {
        Participant {
            id: PersonId::Native([n; 16]),
            role,
            devices: vec![DeviceId([n; 32])],
        }
    }

    #[test]
    fn one_vote_and_one_receipt_per_person_in_groups() {
        for size in [3, 5] {
            let mut owner = participant(1, Role::Owner);
            let mut editor = participant(2, Role::Editor);
            let owner_mac = DeviceId([10; 32]);
            let editor_mac = DeviceId([20; 32]);
            owner.devices.push(owner_mac);
            editor.devices.push(editor_mac);
            let mut people = vec![owner, editor, participant(3, Role::Editor)];
            people.extend((4..=size).map(|n| participant(n, Role::Viewer)));
            let project = Project::new(PROJECT, 8, people).unwrap();
            let first = DeviceId([2; 32]);
            let voters = project.voters(&[first, editor_mac, owner_mac]).unwrap();
            assert_eq!(voters.len(), 2);

            let mut edit = project.local_edit(EDIT, owner_mac, 7, 42).unwrap();
            assert_eq!(edit.project, PROJECT);
            assert_eq!(edit.author, PersonId::Native([1; 16]));
            assert_eq!(
                (edit.membership_version, edit.source_seq, edit.revision),
                (8, 7, 42)
            );
            let delivery = &mut edit.delivery;
            assert_eq!(delivery.recipients().len(), usize::from(size - 1));
            assert!(!delivery.stored_on_server);
            delivery.stored_on_server = true;
            assert!(delivery.received().is_empty());
            assert!(delivery.acknowledge(DeviceId([1; 32])).is_err());
            for device in [editor_mac, editor_mac, first] {
                delivery.acknowledge(device).unwrap();
                assert_eq!(
                    delivery.received(),
                    HashSet::from([PersonId::Native([2; 16])])
                );
            }
            assert_eq!(delivery.applied_devices().len(), 2);
            delivery.acknowledge(DeviceId([3; 32])).unwrap();
            assert_eq!(delivery.received().len(), 2);
        }
    }

    #[test]
    fn v1_status_preserves_roles_and_excludes_pending_devices() {
        let project = "ab".repeat(16);
        let owner = "01".repeat(32);
        let member = "02".repeat(32);
        let status = |key: &str, role: &str| Project::from_v1(&project, 2, &owner, key, role);
        let alone = status("", "").unwrap();
        assert_eq!(alone.participants().len(), 1);
        let guest = DeviceId([2; 32]);
        assert_eq!(alone.voters(&[guest]), Err(IdentityError::UnknownDevice));

        let pair = status(&member, "editor").unwrap();
        assert_eq!(pair.participants().len(), 2);
        let edit = pair.local_edit(EDIT, guest, 1, 4).unwrap();
        assert_eq!(edit.project, ProjectId([0xab; 16]));
        assert_eq!(edit.membership_version, 2);
        assert_eq!(edit.author, PersonId::V1(guest));
        assert_eq!(
            edit.delivery.recipients(),
            HashSet::from([PersonId::V1(DeviceId([1; 32]))])
        );

        let pair = status(&member, "viewer").unwrap();
        assert_eq!(pair.voters(&[guest]), Err(IdentityError::ReadOnly));
        assert!(matches!(
            pair.local_edit(EDIT, guest, 1, 4),
            Err(IdentityError::ReadOnly)
        ));
        for (key, role) in [
            (&owner[..], "editor"),
            (&member, "pending"),
            (&member, "owner"),
            ("", "editor"),
            ("00", "viewer"),
        ] {
            assert!(status(key, role).is_err());
        }
        assert!(status(&"FF".repeat(32), "editor").is_err());
    }

    #[test]
    fn rejects_ambiguous_membership() {
        let owner = || participant(1, Role::Owner);
        let mut duplicate_device = participant(2, Role::Editor);
        duplicate_device.devices.push(DeviceId([1; 32]));
        for people in [
            vec![participant(1, Role::Viewer)],
            vec![owner(), participant(2, Role::Owner)],
            vec![owner(), participant(1, Role::Editor)],
            vec![owner(), duplicate_device],
        ] {
            assert!(matches!(
                Project::new(PROJECT, 1, people),
                Err(IdentityError::InvalidMembership)
            ));
        }
    }
}
