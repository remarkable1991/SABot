const { SlashCommandBuilder, EmbedBuilder, ChannelType, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const TOURNAMENT_HOST_ROLE_ID = '1229360017581539421';
const LIVE_SETTINGS_CHANNEL_ID = '1534192105533083648';
const ASYNC_SETTINGS_CHANNEL_ID = '1084215554841264169';

function parseRoundAndTable(threadTitle, fileName, defaultRoundNum) {
  const cleanTitle = threadTitle.trim();
  const lowerTitle = cleanTitle.toLowerCase();
  const lowerFile = fileName.toLowerCase();

  const isFinals = lowerTitle.includes('semi') || lowerTitle.includes('grand') || lowerTitle.includes('final') ||
                   lowerFile.includes('semi') || lowerFile.includes('grand') || lowerFile.includes('final') || lowerFile.includes('playoff');

  if (isFinals) {
    const roundType = 'Finals';
    let tableIdentifier = cleanTitle;

    if (/grand/i.test(cleanTitle)) {
      tableIdentifier = 'Grand Final!';
    } else if (/semi\s*final\s*1/i.test(cleanTitle) || /sf\s*1/i.test(cleanTitle) || /semi\s*1/i.test(cleanTitle)) {
      tableIdentifier = 'Semi Final 1';
    } else if (/semi\s*final\s*2/i.test(cleanTitle) || /sf\s*2/i.test(cleanTitle) || /semi\s*2/i.test(cleanTitle)) {
      tableIdentifier = 'Semi Final 2';
    } else if (/semi\s*final\s*(\d+)/i.test(cleanTitle)) {
      const num = cleanTitle.match(/semi\s*final\s*(\d+)/i)[1];
      tableIdentifier = `Semi Final ${num}`;
    }

    return { roundType, tableIdentifier, isFinals: true };
  }

  // Swiss Game Rounds (Game 1, Game 2, Game 3...)
  const roundMatch = cleanTitle.match(/game\s*(\d+)|round\s*(\d+)/i);
  const roundNum = roundMatch ? (roundMatch[1] || roundMatch[2]) : defaultRoundNum;
  const roundType = `Game ${roundNum}`;

  const tableMatch = cleanTitle.match(/table\s*(\d+)/i);
  const tableIdentifier = tableMatch ? `Table ${tableMatch[1]}` : cleanTitle;

  return { roundType, tableIdentifier, isFinals: false };
}

function extractMatchCode(tournamentNum, roundType, tableIdentifier) {
  if (roundType === 'Finals') {
    if (/grand/i.test(tableIdentifier)) return `${tournamentNum}GT`;
    const sfNum = tableIdentifier.replace(/\D/g, '') || '1';
    return `${tournamentNum}GT${sfNum}`;
  }

  const roundNum = roundType.replace(/\D/g, '') || '1';
  const tableNum = tableIdentifier.replace(/\D/g, '') || '1';
  return `${tournamentNum}G${roundNum}T${tableNum}`;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('mass-threads')
    .setDescription('Create match threads and ping groups from a pre-processed bot-ready CSV')
    .addAttachmentOption((option) =>
      option
        .setName('csv')
        .setDescription('Upload the pre-processed bot-ready CSV file')
        .setRequired(true)
    )
    .addIntegerOption((option) =>
      option
        .setName('tournament')
        .setDescription('Optional: Override tournament number (auto-detected from filename if omitted)')
        .setRequired(false)
    ),

  async execute(interaction, { supabase, discordClient }) {
    await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

    const member = interaction.member;
    const isHost = member.roles.cache.has(TOURNAMENT_HOST_ROLE_ID);
    const isAdmin = member.permissions.has('Administrator');

    if (!isHost && !isAdmin) {
      return await interaction.editReply({
        content: `❌ You do not have permission to run this command. Only users with the <@&${TOURNAMENT_HOST_ROLE_ID}> role can execute mass thread creation.`
      });
    }

    const attachment = interaction.options.getAttachment('csv');
    if (!attachment || !attachment.name.endsWith('.csv')) {
      return await interaction.editReply({ content: '❌ Please upload a valid `.csv` file.' });
    }

    const fileName = attachment.name.toLowerCase();
    const explicitTournamentNum = interaction.options.getInteger('tournament');
    const tNumMatch =
      fileName.match(/(?:^|[^a-z0-9])(?:t|tournament[_-]?|async[_-]|live[_-])(\d+)(?:[^a-z0-9]|$)/i) ||
      fileName.match(/^(\d+)(?:[_-]|$)/);
    const roundMatch = fileName.match(/round_?(\d+)|game_?(\d+)/i);
    const isLiveFile = fileName.includes('live');

    let defaultTournamentNum = explicitTournamentNum ?? (tNumMatch ? parseInt(tNumMatch[1], 10) : null);
    if (!defaultTournamentNum) {
      const { data: latestTourney } = await supabase
        .from('tournaments')
        .select('tournament_num')
        .order('tournament_num', { ascending: false })
        .limit(1)
        .maybeSingle();
      defaultTournamentNum = latestTourney?.tournament_num || null;
    }

    if (!defaultTournamentNum) {
      return await interaction.editReply({
        content: '❌ Could not detect a tournament number from the filename. Include `t19` in the filename or pass the `tournament` option.'
      });
    }

    const defaultRoundNum = roundMatch ? parseInt(roundMatch[1] || roundMatch[2], 10) : 1;

    try {
      const response = await fetch(attachment.url);
      if (!response.ok) throw new Error('Failed to download file from Discord CDN');
      const csvText = await response.text();

      const lines = csvText.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
      if (lines.length <= 1) {
        return await interaction.editReply({ content: '❌ The CSV file appears to be empty or contains only headers.' });
      }

      // Fetch tournament format artwork & play_mode from public.tournaments
      const { data: tournamentInfo } = await supabase
        .from('tournaments')
        .select('tournament_num, name, format_image_url, play_mode, start_date')
        .eq('tournament_num', defaultTournamentNum)
        .maybeSingle();

      const formatImageUrl = tournamentInfo?.format_image_url || null;
      const dbPlayMode = String(tournamentInfo?.play_mode || '').trim().toLowerCase();

      await interaction.editReply({ content: `⚙️ Parsing CSV file and launching private threads for Tournament #${defaultTournamentNum}...` });

      const parentChannel = interaction.channel;
      const guild = interaction.guild;
      let createdCount = 0;

      for (let i = 1; i < lines.length; i++) {
        const columns = lines[i].split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/).map(c => c.replace(/^"|"$/g, '').trim());
        if (columns.length < 2) continue;

        const rawThreadTitle = columns[0];
        const rawPings = columns[1];
        const slots = [columns[2], columns[3], columns[4]].filter(s => s && s !== 'No Backup Slot Secured' && s !== '');

        // If time slots exist in the row OR filename includes 'live' OR DB play_mode is 'live', treat as live
        const isLiveMatch = isLiveFile || slots.length > 0 || dbPlayMode === 'live';
        const rowMode = isLiveMatch ? 'live' : 'async';
        const rowStatus = isLiveMatch ? 'pending_votes' : 'published';

        const settingsChannelId = isLiveMatch ? LIVE_SETTINGS_CHANNEL_ID : ASYNC_SETTINGS_CHANNEL_ID;
        const settingsLine = formatImageUrl
          ? `⚙️ **Game Settings:** <#${settingsChannelId}> · **[View Settings Image](${formatImageUrl})**`
          : `⚙️ **Game Settings:** <#${settingsChannelId}>`;

        const { roundType, tableIdentifier, isFinals } = parseRoundAndTable(rawThreadTitle, fileName, defaultRoundNum);
        const matchCode = extractMatchCode(defaultTournamentNum, roundType, tableIdentifier);

        const resolvedPings = [];
        const playerDiscordIds = [];
        const playerNames = [];
        const items = rawPings.split(',').map(p => p.trim());

        for (const item of items) {
          if (item.startsWith('@')) {
            const parts = item.split(' ');
            const username = parts[0].slice(1);
            const ign = parts.slice(1).join(' ').replace(/[()]/g, '');

            playerNames.push(ign || username);

            try {
              const members = await guild.members.search({ query: username, limit: 1 });
              const matchedMember = members.first();
              if (matchedMember) {
                resolvedPings.push(`${matchedMember.toString()} (${ign})`);
                playerDiscordIds.push(matchedMember.id);
              } else {
                resolvedPings.push(`\`@${username}\` (${ign})`);
              }
            } catch {
              resolvedPings.push(`\`@${username}\` (${ign})`);
            }
          } else {
            const rawName = item.replace(/\*\*/g, '').trim();
            playerNames.push(rawName);
            resolvedPings.push(item);
          }
        }

        const displayThreadTitle = isFinals ? `${roundType} ·${tableIdentifier}` : `${roundType} ·${tableIdentifier}`;
        const formattedThreadName = `🏆 [${matchCode}]${displayThreadTitle}`;

        const thread = await parentChannel.threads.create({
          name: formattedThreadName,
          autoArchiveDuration: 10080,
          type: ChannelType.PrivateThread,
          reason: `Matchmaking Setup ${matchCode}`
        });

        const rulesEmbed = new EmbedBuilder()
          .setTitle(`🏆 Match Coordination: ${displayThreadTitle} [${matchCode}]`)
          .setColor(0xC9A24B)
          .setTimestamp();

        if (formatImageUrl) {
          rulesEmbed.setImage(formatImageUrl);
        }

        const suggestedSlotsPayload = [];

        if (slots.length > 0) {
          rulesEmbed.setDescription(`Welcome to your tournament matchup! Please read the rules below carefully:`);

          const labels = ['🇦', '🇧', '🇨'];
          slots.forEach((s, idx) => {
            suggestedSlotsPayload.push({ label: labels[idx], time_text: s });
          });

          rulesEmbed.addFields(
            {
              name: '⏳ First 24 hours after the tag!',
              value: 'Vote for which time slot suits you best. Once agreed by all 4, the bot will automatically lock in the earliest date.\n\nThese times are decided based on what you submitted on the website. If you believe this to be wrong, contact an admin ASAP!\n\nIf you selected times but now cannot play on any of them, use `/time` to submit an agreed alternative time.',
              inline: false
            },
            {
              name: '🔄 Rescheduling',
              value: 'If you agreed to a time but need to change, let your opponents and an admin know ASAP at least 24 hours before.',
              inline: false
            },
            {
              name: '💤 Player Non-Responsiveness',
              value: 'Tag your opponents if they do not respond. If a player fails to respond for over 24 hours, tag our tournament support team.',
              inline: false
            },
            {
              name: '🎮 Table Setup & Settings',
              value: `Any player can host this table. Coordinate who hosts, create the match in-game, and share the password directly in this thread.\n${settingsLine}`,
              inline: false
            },
            {
              name: '📸 Reporting Results',
              value: 'Once the game concludes, upload your final screenshot to:\n🔗 **[dunestats.cc/tournament](https://dunestats.cc/tournament)**',
              inline: false
            }
          );

          const slotText = suggestedSlotsPayload.map(s => `${s.label} ${s.time_text}`).join('\n');
          const nonVoterTags = playerDiscordIds.length > 0
            ? playerDiscordIds.map(id => `<@${id}>`).join(', ')
            : 'All Players';

          rulesEmbed.addFields({
            name: '📅 Suggested Time Slots & Votes',
            value: `${slotText}\n\n**⏳ Did not vote yet (0/4):**\n${nonVoterTags}`,
            inline: false
          });

        } else {
          rulesEmbed.setDescription(`Welcome to your tournament matchup! Please read the rules below carefully:`);
          rulesEmbed.addFields(
            {
              name: '🚀 Starting the Match',
              value: 'When you are ready to begin, run `/time` directly in this thread or click **Mark Game Started** to mark the game as **Ongoing**.',
              inline: false
            },
            {
              name: '🎮 Table Setup & Settings',
              value: `Any player can host this table. Coordinate who hosts, create the match in-game, and share the password directly in this thread.\n${settingsLine}`,
              inline: false
            },
            {
              name: '💤 Turn Pings & Timers',
              value: 'Tag the next player when it is their turn. If a player takes over 24 hours without notice, tag Tournament Support.',
              inline: false
            },
            {
              name: '📸 Reporting Results',
              value: 'Once the game concludes, upload your final screenshot to:\n🔗 **[dunestats.cc/tournament](https://dunestats.cc/tournament)**',
              inline: false
            }
          );
        }

        const message = await thread.send({
          content: `👥 **Participants:** ${resolvedPings.join(' | ')}\n🛡️ **Support:** <@&${TOURNAMENT_HOST_ROLE_ID}>`,
          embeds: [rulesEmbed]
        });

        if (slots.length > 0) {
          const labels = ['🇦', '🇧', '🇨'];
          for (let idx = 0; idx < slots.length; idx++) {
            await message.react(labels[idx]);
          }
        }

        // Insert or update schedule record with clean round_type & table_identifier
        const { data: scheduleRow, error: scheduleError } = await supabase
          .from('tournament_match_schedules')
          .upsert({
            tournament_num: defaultTournamentNum,
            round_type: roundType,
            table_identifier: tableIdentifier,
            match_code: matchCode,
            mode: rowMode,
            thread_id: thread.id,
            message_id: message.id,
            player_discord_ids: playerDiscordIds,
            player_names: playerNames,
            suggested_slots: suggestedSlotsPayload,
            status: rowStatus,
            updated_at: new Date().toISOString()
          }, { onConflict: 'tournament_num,round_type,table_identifier' })
          .select('id')
          .single();

        if (scheduleError) {
          console.error('Failed to upsert tournament_match_schedules row:', scheduleError);
        }

        if (slots.length === 0 && scheduleRow?.id) {
          const startBtn = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId(`async_start_${scheduleRow.id}`)
              .setLabel('🚀 Mark Game Started')
              .setStyle(ButtonStyle.Success)
          );
          await message.edit({ components: [startBtn] }).catch((err) => console.error('Failed to attach start button:', err));
        }

        createdCount++;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      await interaction.followUp({ content: `✅ Successfully created **${createdCount}** private threads!`, flags: [MessageFlags.Ephemeral] });

    } catch (error) {
      console.error('Failed processing the CSV or creating threads:', error);
      await interaction.editReply({ content: '⚠️ An error occurred while parsing the CSV or generating the threads.' });
    }
  }
};
