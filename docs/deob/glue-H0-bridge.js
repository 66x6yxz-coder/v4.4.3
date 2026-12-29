H0 = {
      '\x42\x70': () => dr.IG.flatMap(IF => [IF.bk(), IF.j7?.['\x63\x42'], !IF.Mf && w9.now() - IF.Al > 0x190]),
      '\x70\x68'(IF, Ih, ID) {
        const Vz = LZ,
          IK = [IF, Ih];
        dr.IG.forEach((Ic, Iu) => {
          const IQ = ID >> 0x2 * Iu;
          0x1 & IQ && IK[Iu] && dr.P$(), 0x2 & IQ && dr.gj(), IK[Iu] && !Ic.bk() && dr.bC(Ic);
        }), dr.iM = !0x0, dr.Zp();
      },
      '\x66\x4b'(IF) {
        const VA = LZ;
        lh.cDisableAutoZoom || (dr.NU = IF);
      },
      '\x77\x57': (IF, Ih, ID) => HL.H7({
        '\x7a\x52': Ih,
        '\x79\x66': ID,
        '\x7a\x57': IF
      }),
      '\x64\x49': (IF, Ih) => Hj.Bb(IF, {
        '\x7a\x52': Ih
      }),
      '\x5a\x4d'(IF, Ih) {},
      '\x43\x58'() {
        const VR = LZ;
        sj.SPT();
      },
      '\x50\x78'(IF) {
        const Vw = LZ;
        IF !== IN.LU && dr.Az("Client validation warning (code ".concat(IF, '\x29\x2e'));
      },
      '\x61\x70'(IF) {
        dr.KE = IF, Ow(), IF && !dr.m1.h6 && (OR(), dr.m1.h6 = !0x0);
      },
      '\x57\x73'() {
        const Vd = LZ;
        l8 && Od(l8.uid);
      },
      '\x76\x6c'(IF) {
        const Vl = LZ;
        lh.cAutoDecline ? sj.w4f(!0x1) : (RM("#popup-party-text").text(''.concat(Ok(IF), " has invited you to a party.")), Oc(RM("#popup-party")));
      },
      '\x54\x4a'(IF) {
        const Vs = LZ,
          Ih = {},
          ID = [];
        let IK = -0x1;
        const Ic = IF.length / 0x3;
        for (let Iu = 0x0; Iu < Ic; Iu++) {
          const IQ = IF[0x3 * Iu],
            Ir = IF[0x3 * Iu + 0x1],
            IG = IF[0x3 * Iu + 0x2];
          IQ && (IK = Ir);
          const IU = dr.sq[dr.uK[Ir]],
            Iy = IU ?? {
              '\x65\x6b': 0x0,
              '\x68\x61': 0x0,
              '\x72\x76': 0x0,
              '\x4b\x62': Rd.zI,
              '\x42\x7a': IO(Ir)
            };
          Ih[Ir] = Iu, ID.push({
            ...Iy,
            '\x7a\x52': Ir,
            '\x6f\x67': IQ,
            '\x6e\x74': IG || "An unnamed cell",
            '\x74\x38': 0x0
          }), IU || dr._K.lH(Ir)?.['\x4f\x46'](!0x0);
        }
        for (const IX in dr.uK) if (null == Ih[IX]) {
          const IT = dr._K.lH(+IX);
          IT && IT.OF(!0x1);
        }
        dr.sq = ID, dr.uK = Ih, dr.xt(), dr.TN !== IK && (dr.TN = IK, "block" === dk.css("display") && HH.S9()), Ic > 0x0 ? (dr.LW(), dr.Gn()) : dr.JA();
      },
      '\x74\x51'(IF) {
        const VH = LZ,
          Ih = IF.length;
        if (Ih === dr.sq.length) {
          for (let ID = 0x0; ID < Ih; ID++) {
            const IK = dr.sq[ID],
              Ic = IF[ID];
            IK.Kb = Ic[0x0], IK.Kb === Rd.BB && (IK.ek = Ic[0x1], IK.ha = Ic[0x2], IK.rv = Ic[0x3]);
          }
          dJ.LW(dr.sq), dr.LW();
        }
      },
      '\x69\x48'(IF) {
        const VO = LZ,
          Ih = dr.Pm;
        dr.Pm = IF || null, dr.Pm ? ao.history.replaceState("page", '', '\x23'.concat(dr.Za, '\x26').concat(dr.Pm)) : null != Ih && ao.history.replaceState("page", '', '\x20'), dr.Gn();
      },
      '\x41\x6a'(IF) {
        const VI = LZ;
        dr.Aj.length = 0x0;
        const Ih = IF.length / 0x2;
        for (let ID = 0x1; ID <= Ih; ID++) {
          const IK = IF[0x2 * (ID - 0x1)],
            Ic = IF[0x2 * (ID - 0x1) + 0x1] || "An unnamed cell",
            Iu = ''.concat(ID, '\x2e\x20').concat(Ic);
          let IQ;
          dr.DJ(IK) ? IQ = 0x0 : null != dr.uK[IK] && (IQ = 0x1), dr.Aj.push({
            '\x79\x66': IK,
            '\x6e\x74': Ic,
            '\x52\x36': Iu,
            '\x43\x6a': IQ
          });
        }
        dr.kT();
      },
      '\x73\x56'(IF, Ih) {
        const Vj = LZ;
        dr.Aj.length = 0x0;
        for (let ID = 0x0; ID < Ih.length; ID++) dr.Aj.push({
          '\x52\x36': Ih[ID],
          '\x43\x6a': ID === IF ? 0x0 : void 0x0
        });
        dr.kT();
      },
      '\x52\x68'(IF) {
        dr.IG[0x0].Rh = IF;
      },
      '\x71\x54'(IF, Ih, ID, IK, Ic, Iu) {
        const VJ = LZ,
          IQ = {};
        IQ.b$ = Ih, IQ.Zj = ID, IQ.Pn = IK - Ih, IQ.gA = Ic - ID, dr.IG[0x0].yf = IF, dr.QR(IQ), dr.m1.$z = Iu, dr.wZ.wb(), dr.wZ._N(!0x0), null != l3 && sj.gVz(l3), dr.Uk = !0x0, dr.Gn(), dC.css("display", "none"), RM("#scrimmage-btn-leave").css("display", "none");
      },
      '\x6b\x71'() {
        dr.ca();
      },
      '\x75\x33'(IF, Ih, ID, IK) {
        const Ic = {};
        Ic.b$ = IF, Ic.Zj = Ih, Ic.Pn = ID - IF, Ic.gA = IK - Ih, dr.QR(Ic);
      },
      '\x62\x50'(IF, Ih) {
        dr.m1.$B = IF, dr.m1.bP = Ih;
      },
      '\x50\x78\x64'(IF) {
        IF > 0x0 ? (Op(dm.qo), dm.eC(IF)) : Om(dm.qo);
      },
      '\x4f\x62\x67'(IF) {
        dr.Az(IF);
      },
      '\x4c\x66\x33'() {
        const Vg = LZ,
          IF = w9.now() - dG;
        if (dr.W0 || (sj.bEY(IF), dr.W0 = !0x0), dr.Lf3 === IF) return;
        let Ih = '';
        lh.cColoredPing || (Ih = IF < 0x64 ? s5.uiGameColorSuccess : IF < 0xc8 ? s5.uiGameColorWarning : s5.uiGameColorError), dr.Lf3 = IF, dm.FX.style.color = Ih, dm.FX.textContent = ''.concat(IF, '\x6d\x73');
      },
      '\x66\x44\x4f'(IF, Ih, ID, IK, Ic, Iu, IQ, Ir) {
        const VM = LZ;
        if (lz.includes(IK)) return;
        const IG = sX(Ih);
        let IU = ID,
          Iy = Ic;
        const IX = Iu || "An unnamed cell",
          IT = IA(Ok(IQ));
        let j0,
          j1 = IC.ALL;
        switch (IF) {
          case 0x1:
            j0 = "Party", j1 = IC.PARTY, lh.cChatNotify && lk.sq.f3(''.concat(IX, '\x3a\x20').concat(IT));
            break;
          case 0x2:
            j0 = "Admin", j1 = IC.ADMIN, lh.cChatNotify && lk.NY.f3(''.concat(IX, '\x3a\x20').concat(IT));
            break;
          default:
            j0 = "All";
        }
        const j2 = wV.createElement("span");
        if (Iy.length > 0x0) {
          const j7 = function (j8) {
            const Vb = VM;
            if (Aj.test(j8)) return Ag(j8, "title-red-glow");
            const j9 = AI.get(j8) ?? 0x0,
              ja = AO[j9];
            if (ja?.["text"] === j8) return function (jA, jR, jw) {
              const VL = Vb,
                jd = wV.createElement("span");
              jd.className = "title-image", jd.style.width = ''.concat(jw.width, '\x65\x6d');
              const jl = wV.createElement("span");
              jl.className = "title-image-anchor";
              const jH = wV.createElement("img");
              return jH.src = "assets/title-".concat(jR, ".webp"), jH.srcset = "assets/title-".concat(jR, ".webp 1x, assets/title-").concat(jR, "@2x.webp 2x"), jH.alt = '', jH.draggable = !0x1, jH.style.left = ''.concat(jw.left, '\x65\x6d'), jH.style.top = ''.concat(jw.top, '\x65\x6d'), jH.style.width = ''.concat(jw.imageWidth, '\x65\x6d'), jH.style.height = ''.concat(jw.imageHeight, '\x65\x6d'), jl.appendChild(jH), jd.append(jl, jA), jd;
            }(j8, j9, ja);
            const jz = AJ.get(j9);
            return null != jz ? Ag(j8, jz) : null;
          }(Iy);
          null != j7 ? (j2.textContent = '\x5b'.concat(j0, " - "), j2.appendChild(j7), j2.appendChild(wV.createTextNode('\x5d\x20'))) : j2.textContent = '\x5b'.concat(j0, " - ").concat(Iy, '\x5d\x20');
        } else j2.textContent = '\x5b'.concat(j0, '\x5d\x20');
        const j3 = wV.createElement('\x74\x64');
        j3.appendChild(j2);
        const j4 = wV.createElement("span");
        if (j4.textContent = IX, j4.dataset.yf = wH(IK), j4.style.color = IG, j4.className = "chat-name", lh.cShowChatIds) {
          const j8 = wV.createElement("span");
          j8.textContent = '\x20\x28'.concat(IK, '\x29'), z6.assign(j8.style, {
            '\x66\x6f\x6e\x74\x57\x65\x69\x67\x68\x74': "bolder",
            '\x70\x6f\x69\x6e\x74\x65\x72\x45\x76\x65\x6e\x74\x73': "all",
            '\x75\x73\x65\x72\x53\x65\x6c\x65\x63\x74': "all"
          }, !lh.cColoredChatIds && {
            '\x63\x6f\x6c\x6f\x72': "gray"
          }), j4.appendChild(j8);
        }
        j3.appendChild(j4);
        const j5 = wV.createElement("span");
        j5.textContent = '\x3a\x20', j3.appendChild(j5);
        const j6 = wV.createElement("span");
        j6.dataset.msgid = Ir, j6.innerHTML = IT, j6.style.color = IJ[IU], j3.appendChild(j6), Ob(j1, j3);
      },
      '\x55\x39\x49'(IF, Ih, ID, IK, Ic, Iu, IQ) {
        const Vv = LZ,
          Ir = Ok(IF) || "An unnamed cell";
        if (lz.includes(Ih)) return;
        const IG = sX(ID),
          IU = Ok(IK) || "An unnamed cell",
          Iy = sX(Iu),
          IX = IA(Ok(IQ)),
          IT = wV.createElement('\x74\x64'),
          j0 = wV.createElement("span");
        j0.textContent = Ir, j0.dataset.yf = wH(Ih), j0.style.color = IG, j0.className = "chat-name", IT.appendChild(j0);
        const j1 = wV.createElement("span");
        j1.textContent = " > ", IT.appendChild(j1);
        const j2 = wV.createElement("span");
        j2.textContent = IU, j2.dataset.yf = wH(Ic), j2.style.color = Iy, j2.className = "chat-name", IT.appendChild(j2);
        const j3 = wV.createElement("span");
        j3.innerHTML = '\x3a\x20'.concat(IX), IT.appendChild(j3), Ob(IC.WHISPER, IT), lh.cChatNotify && lk.U9I.f3(''.concat(Ir, " &gt ").concat(IU, '\x3a\x20').concat(IX));
      },
      '\x75\x35\x51'(IF, Ih) {
        const VY = LZ,
          ID = Ok(Ih),
          IK = RM(".chat-table [data-msgid='".concat(IF, '\x27\x5d'));
        ID.length > 0x0 ? IK.html(IA(ID)) : IK.closest('\x74\x72').remove();
      },
      '\x74\x38\x74'() {
        const VV = LZ;
        dM.stop(!0x0).hide(), dM.visible = !0x1, dC.css("display", "block"), RM("#scrimmage-btn-leave").css("display", "none"), dr.QR(null);
      },
      '\x78\x79\x76'(IF, Ih, ID) {
        const VZ = LZ;
        dr.Aj = [{
          '\x52\x36': "Mode: ".concat(IF)
        }, {
          '\x52\x36': "Time: ".concat(RG(Ih))
        }, {
          '\x52\x36': "Queued players: ".concat(ID)
        }], dr.kT("Queue");
      },
      '\x72\x50\x69'(IF) {
        const Vq = LZ;
        dr.Aj.length = 0x0, dr.kT("Queue"), dr.Az("You have left the queue for [".concat(IF, '\x5d'));
      },
      '\x4e\x51\x48'(IF) {
        const Vx = LZ;
        0x0 === IF ? (dr.Az("A match has been found. Good luck and have fun!"), lR || "granted" !== R8?.["permission"] || new R8("Your match has started.", {
          '\x69\x63\x6f\x6e': "https://gota.io/assets/images/favicon.png"
        })) : 0x1 === IF && RM("#scrimmage-btn-leave").css("display", "block");
      },
      '\x64\x45\x67'(IF) {
        const VS = LZ,
          [Ih, ID, IK, Ic] = IF,
          Iu = RM("#scrimmage-mode-select"),
          IQ = RM("#scrimmage-mode-info"),
          Ir = AC(Iu.val());
        Iu.empty(), IQ.empty();
        const IG = new aK();
        for (const [Iy, IX, IT] of Ih) {
          const j0 = wV.createElement("option");
          j0.innerHTML = IX, j0.value = wH(Iy), Iu.append(j0);
          const j1 = wV.createElement("div");
          j1.innerHTML = IT, j1.id = "scrimmage-info-".concat(Iy), j1.style.display = "none", IQ.append(j1), IG.add(Iy);
        }
        const IU = {};
        IU.nK = {}, IU.Xc = {}, IU.v_ = [], l4 = IU;
        for (const [j2, j3] of ID) l4.nK[j2] = {
          '\x7a\x52': j2,
          '\x6e\x74': j3
        };
        for (const [j4, j5] of IK) l4.Xc[j4] = {
          '\x7a\x52': j4,
          '\x6e\x74': j5
        };
        for (const [j6, j7, j8, j9, ja, jz] of Ic) l4.v_.push({
          '\x6e\x74': j6,
          '\x6e\x4b': j7,
          '\x58\x63': j8,
          '\x64\x33': j9,
          '\x79\x48': ja,
          '\x66\x74': jz
        });
        RM("#scrimmage-custom-btn-container").css("display", 0x0 === l4.v_.length ? "none" : "block"), dm.bQ.empty();
        for (let jA = 0x0; jA < l4.v_.length; jA++) dm.bQ.append("<option value='".concat(jA, '\x27\x3e').concat(l4.v_[jA].nt, "</option>"));
        IG.has(Ir) ? (Iu.val(Ir), Iu.trigger("change")) : (Iu.prop("selectedIndex", 0x0), Iu.trigger("change"));
      },
      '\x6c\x61\x50'(IF, Ih, ID, IK, Ic, Iu, IQ, Ir, IG, IU, Iy, IX) {
        const Vf = LZ;
        RM(".scrimmage-full").css("display", "none"), dk.css("display", "block"), HH.Rd(IF), HH.I7(Ih), HH.Nw(ID), HH.KY(IK), HH.si(Ic), HH.HJ(Iu), HH.ps(IQ), HH.ar(Ir), HH.VX(IG), HH.jP(IU), HH.Fm(Iy);
        for (let IT = 0x0; IT < IX.length; IT++) dr.sq[IT].t8 = IX[IT];
        HH.i5(), HH.S9();
      },
      '\x4a\x67\x31'(IF, Ih, ID, IK, Ic) {
        const VP = LZ;
        switch (IF) {
          case Rw.je:
            HH.I7(Ih);
            break;
          case Rw.Fd:
            HH.Nw(Ih);
            break;
          case Rw.i7:
            HH.KY(Ih);
            break;
          case Rw.Ew:
            HH.si(Ih);
            break;
          case Rw._i:
            HH.VX(!!Ih);
            break;
          case Rw.qO:
            dr.sq[Ih].t8 = ID, HH.ES(Ih);
            break;
          case Rw.Ms:
            for (let Iu = 0x0; Iu < Ic.length; Iu++) dr.sq[Iu].t8 = Ic[Iu];
            HH.i5();
            break;
          case Rw.Ar:
            HH.HJ(Ih);
            break;
          case Rw.Z5:
            HH.ps(Ih);
            break;
          case Rw.lS:
            HH.ar(!!Ih);
            break;
          case Rw.PX:
            HH.jP(!!Ih);
            break;
          case Rw.gP:
            HH.Fm(!!Ih);
            break;
          case Rw.bm:
            HH.Rd(IK);
        }
      },
      '\x71\x6e\x51'() {
        dr._I();
      },
      '\x76\x47\x49'(IF) {
        const VN = LZ;
        RM(".scrimmage-full").css("display", "none"), RM("#scrimmage-lobbies").css("display", "block"), l5 = {};
        const Ih = RM("#scrimmage-lobbies-tbody").empty();
        for (const ID of IF) {
          const [IK, Ic, Iu, IQ, Ir, IG, IU, Iy, IX] = ID,
            IT = {
              '\x7a\x52': IK,
              '\x6e\x74': Ic,
              '\x71\x42': Iu,
              '\x4d\x30': IQ || "An unnamed cell",
              '\x41\x5a': Ir,
              '\x50\x51': IG,
              '\x59\x34': IU,
              '\x67\x56': Iy,
              '\x54\x73': IX
            };
          l5[IK] = IT;
          const j0 = IT.Ts ? "<div class='scrimmage-lock'></div>" : '';
          Ih.append("<tr data-lobby='".concat(IT.zR, '\x27\x3e').concat([''.concat(j0).concat(Ok(IT.nt)), Ok(IT.M0), l4.v_[IT.AZ].nt, l4.nK[IT.PQ].nt, ''.concat(IT.Y4, '\x2f').concat(IT.gV)].map(j1 => "<td><span class=\"lobby-cell\">".concat(j1, "</span></td>")).join(''), "</tr>"));
        }
        RM("#scrimmage-lobbies-tbody tr").on("click", function () {
          const VC = VN;
          RM(".custom-game-selected").removeClass("custom-game-selected"), l0 = AC(this.dataset.lobby), RM(this).addClass("custom-game-selected");
        });
      },
      '\x65\x4a\x62'(IF, Ih, ID, IK) {
        const VW = LZ;
        sT(IF)?.["eJb"](Ih, ID, IK);
      },
      '\x6f\x5a\x4c'(IF, Ih) {
        const VE = LZ;
        sT(IF)?.["oZL"](Ih);
      },
      '\x6e\x78\x45'(IF, Ih) {
        const Vk = LZ;
        sT(IF)?.["nxE"](Ih);
      },
      '\x70\x68\x66'(IF) {
        const VB = LZ;
        IF !== IN.b3 && (IF !== IN.ZH ? dr.le(!0x0) : (dr.Az("Invalid authentication token! Please logout and try again!"), dr.le(!0x1)));
      },
      '\x7a\x66\x4c'(IF) {
        const Vm = LZ;
        HD(Ry.parse(IF));
      },
      '\x51\x43\x61'(IF, Ih) {
        dr.zY(IF, Ih);
      },
      '\x73\x46\x31'() {
        dr.Bq();
      },
      '\x61\x32\x47'(IF) {
        const Vp = LZ;
        dr.IG[IF]?.["a2G"]();
      }
    }